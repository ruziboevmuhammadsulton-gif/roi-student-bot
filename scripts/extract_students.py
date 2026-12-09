#!/usr/bin/env python3
"""Extract and verify the authorized student dataset from all PDF rosters.

Reads all PDF files in the source directory (configured via ``--source`` or
``STUDENT_PDF_DIR``), handles all observed table
layouts (5-column English, 6-column English with F/M, and 5-column Cyrillic
multi-page rosters), recovers cells with missing table borders, de-interleaves
characters that overflow across column boundaries in PDF stream order,
cross-checks row and word counts against raw PDF text, deduplicates by
normalized ``student_id``, and writes the validated JSON dataset atomically.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import pdfplumber
from pypdf import PdfReader

DEFAULT_SOURCE_DIR = os.environ.get("STUDENT_PDF_DIR", "./student_pdfs")
DEFAULT_OUTPUT_PATH = str(
    Path(__file__).resolve().parent.parent / "data" / "students.json"
)


def collapse_ws(value: str | None) -> str:
    if not value:
        return ""
    return re.sub(r"\s+", " ", value).strip()


def normalize_student_id(raw_id: str) -> str:
    return re.sub(r"\s+", "", raw_id or "").upper()


def detect_header_schema(row_cells: list[str | None]) -> dict[str, Any] | None:
    """Identify table schema from a candidate header row, or return None."""
    cleaned = [collapse_ws(c) for c in row_cells]
    joined_low = " ".join(cleaned).lower()

    # Format B: Cyrillic 5-column table:
    # № | ФИО | Логин (ID студента) | Группа | Факультет
    if "фио" in joined_low and (
        "логин" in joined_low or "факультет" in joined_low or "группа" in joined_low
    ):
        cols = {
            "num": 0,
            "full_name": 1,
            "student_id": 2,
            "group": 3,
            "faculty": 4,
        }
        # If headers are cleanly separated across all 5 cells, map dynamically
        if len(cleaned) >= 5 and all(cleaned[:5]):
            mapped: dict[str, int] = {}
            for idx, cell in enumerate(cleaned):
                cl = cell.lower()
                if cl in ("№", "no", "#"):
                    mapped["num"] = idx
                elif "фио" in cl:
                    mapped["full_name"] = idx
                elif "логин" in cl or "id" in cl:
                    mapped["student_id"] = idx
                elif "группа" in cl:
                    mapped["group"] = idx
                elif "факультет" in cl:
                    mapped["faculty"] = idx
            if {"full_name", "student_id", "group", "faculty"}.issubset(mapped):
                cols = mapped
        return {
            "format": "B_CYRILLIC_5",
            "expected_cols": max(5, len(cleaned)),
            "cols": cols,
        }

    # Format A6: English 6-column table with F/M column:
    # Student Id | Group | Year | F/M | Surname | Name
    has_id_hdr = "student id" in joined_low or (
        bool(cleaned) and cleaned[0].lower() == "id"
    )
    if has_id_hdr and "surname" in joined_low and "f/m" in joined_low:
        cols = {
            "student_id": 0,
            "group": 1,
            "year": 2,
            "gender": 3,
            "surname": 4,
            "first_name": 5,
        }
        if len(cleaned) >= 6 and all(cleaned[:6]):
            mapped = {}
            for idx, cell in enumerate(cleaned):
                cl = cell.lower()
                if "id" in cl:
                    mapped["student_id"] = idx
                elif "group" in cl:
                    mapped["group"] = idx
                elif "year" in cl:
                    mapped["year"] = idx
                elif "f/m" in cl or "gender" in cl or "sex" in cl:
                    mapped["gender"] = idx
                elif "surname" in cl:
                    mapped["surname"] = idx
                elif cl == "name" or "first" in cl:
                    mapped["first_name"] = idx
            if {"student_id", "group", "year", "surname", "first_name"}.issubset(
                mapped
            ):
                cols = mapped
        return {
            "format": "A_EN_6_FM",
            "expected_cols": max(6, len(cleaned)),
            "cols": cols,
        }

    # Format A5: English 5-column table:
    # Student Id / Id | Group | Year / year | Surname | Name
    if has_id_hdr and "surname" in joined_low and "name" in joined_low:
        cols = {
            "student_id": 0,
            "group": 1,
            "year": 2,
            "surname": 3,
            "first_name": 4,
        }
        if len(cleaned) >= 5 and all(cleaned[:5]):
            mapped = {}
            for idx, cell in enumerate(cleaned):
                cl = cell.lower()
                if "id" in cl:
                    mapped["student_id"] = idx
                elif "group" in cl:
                    mapped["group"] = idx
                elif "year" in cl:
                    mapped["year"] = idx
                elif "surname" in cl:
                    mapped["surname"] = idx
                elif cl == "name" or "first" in cl:
                    mapped["first_name"] = idx
            if {"student_id", "group", "year", "surname", "first_name"}.issubset(
                mapped
            ):
                cols = mapped
        return {
            "format": "A_EN_5",
            "expected_cols": max(5, len(cleaned)),
            "cols": cols,
        }

    return None


def compute_col_x_bounds(
    table_obj: Any,
    expected_cols: int,
    page_width: float,
    fallback_bounds: list[tuple[float, float]] | None = None,
) -> list[tuple[float, float]] | None:
    """Compute column (x0, x1) boundaries, extending the last column to page_width."""
    for row in table_obj.rows:
        cells = row.cells
        if len(cells) == expected_cols and all(c is not None for c in cells):
            xs = sorted([(c[0], c[2]) for c in cells], key=lambda pair: pair[0])
            bounds: list[tuple[float, float]] = []
            for idx, (x0, x1) in enumerate(xs):
                left = 0.0 if idx == 0 else x0
                right = page_width if idx == len(xs) - 1 else x1
                bounds.append((left, right))
            return bounds

    if fallback_bounds and len(fallback_bounds) == expected_cols:
        return fallback_bounds

    if table_obj.rows:
        present = [c for c in table_obj.rows[0].cells if c is not None]
        if len(present) == expected_cols:
            xs = sorted([(c[0], c[2]) for c in present], key=lambda pair: pair[0])
            bounds = []
            for idx, (x0, x1) in enumerate(xs):
                left = 0.0 if idx == 0 else x0
                right = page_width if idx == len(xs) - 1 else x1
                bounds.append((left, right))
            return bounds

    return fallback_bounds


def col_index_for_x(x: float, col_bounds: list[tuple[float, float]]) -> int:
    for idx, (left, right) in enumerate(col_bounds):
        if left - 1.0 <= x < right:
            return idx
    return min(
        range(len(col_bounds)),
        key=lambda i: abs((col_bounds[i][0] + col_bounds[i][1]) / 2.0 - x),
    )


def get_row_chars(
    page_chars: list[dict[str, Any]], row_bbox: tuple[float, float, float, float]
) -> list[dict[str, Any]]:
    """Return page characters vertically inside row_bbox in native PDF stream order."""
    _, top, _, bottom = row_bbox
    return [
        ch
        for ch in page_chars
        if top - 1.5 <= ((ch["top"] + ch["bottom"]) / 2.0) <= bottom + 1.5
    ]


def row_has_stream_overlap(row_chars: list[dict[str, Any]]) -> bool:
    """Detect physical horizontal overlap between sequential text runs on the same line."""
    # Track x-spans of non-space characters on the same visual line
    non_space = [ch for ch in row_chars if ch.get("text", "").strip()]
    if len(non_space) < 2:
        return False

    runs: list[tuple[float, float, float]] = []  # (top, x0, x1)
    run_top = non_space[0]["top"]
    run_x0 = non_space[0]["x0"]
    run_x1 = non_space[0]["x1"]

    for prev, curr in zip(non_space, non_space[1:]):
        same_line = abs(curr["top"] - prev["top"]) < 3.0
        backward = curr["x0"] < prev["x1"] - 1.5
        if not same_line or backward:
            runs.append((run_top, run_x0, run_x1))
            run_top = curr["top"]
            run_x0 = curr["x0"]
            run_x1 = curr["x1"]
        else:
            run_x0 = min(run_x0, curr["x0"])
            run_x1 = max(run_x1, curr["x1"])
    runs.append((run_top, run_x0, run_x1))

    for i in range(len(runs)):
        t1, a0, a1 = runs[i]
        for j in range(i + 1, len(runs)):
            t2, b0, b1 = runs[j]
            if abs(t1 - t2) < 3.0:
                overlap = min(a1, b1) - max(a0, b0)
                if overlap > 1.5:
                    return True
    return False


def extract_row_from_stream_chars(
    row_chars: list[dict[str, Any]], col_bounds: list[tuple[float, float]]
) -> list[str]:
    """Reconstruct table cells from native PDF stream chars.

    Preserves overflowing cell text inside its originating column (preventing
    character interleaving when long text spills into the adjacent cell) and
    recovers cells whose PDF borders are incomplete or missing.
    """
    if not row_chars:
        return ["" for _ in col_bounds]

    runs: list[list[dict[str, Any]]] = []
    current_run: list[dict[str, Any]] = []
    prev_non_space: dict[str, Any] | None = None

    for ch in row_chars:
        txt = ch.get("text", "")
        if not txt:
            continue
        if not current_run:
            if txt.strip():
                current_run.append(ch)
                prev_non_space = ch
            continue

        prev = current_run[-1]
        same_line = abs(ch["top"] - prev["top"]) < 3.0
        backward_jump = bool(txt.strip()) and prev_non_space is not None and (
            ch["x0"] < prev_non_space["x1"] - 1.5
        )

        # Check if we jumped across a column boundary with an actual visual gap
        # (overflowing text continues with ~0pt gap; separate column starts after a gap).
        crossed_col_with_gap = False
        if txt.strip() and prev_non_space is not None and same_line and not backward_jump:
            prev_col = col_index_for_x(prev_non_space["x0"], col_bounds)
            curr_col = col_index_for_x(ch["x0"], col_bounds)
            gap = ch["x0"] - prev_non_space["x1"]
            if curr_col != prev_col and gap > 2.5:
                crossed_col_with_gap = True

        if not same_line or backward_jump or crossed_col_with_gap:
            runs.append(current_run)
            current_run = [ch] if txt.strip() else []
            prev_non_space = ch if txt.strip() else None
        else:
            current_run.append(ch)
            if txt.strip():
                prev_non_space = ch

    if current_run:
        runs.append(current_run)

    cols: list[list[tuple[float, float, str]]] = [[] for _ in col_bounds]
    for run in runs:
        first_ns = next((c for c in run if c.get("text", "").strip()), None)
        if first_ns is None:
            continue
        cidx = col_index_for_x(first_ns["x0"], col_bounds)
        # Reconstruct text within this run, inserting spaces on clear word gaps
        parts: list[str] = []
        last_ch: dict[str, Any] | None = None
        for ch in run:
            t = ch.get("text", "")
            if last_ch is not None and t.strip() and last_ch.get("text", "").strip():
                gap = ch["x0"] - last_ch["x1"]
                font_size = float(last_ch.get("size") or 9.0)
                if gap > max(1.2, font_size * 0.16):
                    parts.append(" ")
            parts.append(t)
            last_ch = ch
        text = collapse_ws("".join(parts))
        if text:
            cols[cidx].append((round(first_ns["top"], 1), first_ns["x0"], text))

    result: list[str] = []
    for col_runs in cols:
        col_runs.sort(key=lambda item: (item[0], item[1]))
        result.append(collapse_ws(" ".join(item[2] for item in col_runs)))
    return result


def parse_pdf_file(fpath: str) -> dict[str, Any]:
    fname = os.path.basename(fpath)
    records: list[dict[str, Any]] = []
    schema: dict[str, Any] | None = None
    col_bounds: list[tuple[float, float]] | None = None
    header_count = 0
    recovered_border_rows = 0
    deinterleaved_overlap_rows = 0
    word_audit_issues: list[dict[str, Any]] = []
    pages_count = 0
    zero_text_pages: list[int] = []

    with pdfplumber.open(fpath) as pdf:
        pages_count = len(pdf.pages)
        if pages_count == 0:
            raise ValueError(f"{fname}: PDF has 0 pages")

        for pidx, page in enumerate(pdf.pages, start=1):
            raw_text = page.extract_text() or ""
            if not raw_text.strip():
                zero_text_pages.append(pidx)
                continue

            page_chars = page.chars
            page_words = page.extract_words(keep_blank_chars=False, use_text_flow=False)
            table_objs = page.find_tables() or []
            if not table_objs:
                raise ValueError(f"{fname} p{pidx}: no tables detected")

            extracted_char_stream: list[str] = []
            header_char_stream: list[str] = []

            for tbl_obj in table_objs:
                raw_rows = tbl_obj.extract()
                if not raw_rows:
                    continue

                first_schema = detect_header_schema(raw_rows[0])
                if first_schema is not None:
                    schema = first_schema
                if schema is None:
                    raise ValueError(
                        f"{fname} p{pidx}: unrecognized table header {raw_rows[0]!r}"
                    )

                expected_cols = schema["expected_cols"]
                new_bounds = compute_col_x_bounds(
                    tbl_obj, expected_cols, page.width, col_bounds
                )
                if new_bounds:
                    col_bounds = new_bounds

                for ridx, (raw_row, row_obj) in enumerate(zip(raw_rows, tbl_obj.rows)):
                    row_chars = get_row_chars(page_chars, row_obj.bbox)

                    if detect_header_schema(raw_row) is not None:
                        header_count += 1
                        header_char_stream.extend(
                            ch["text"] for ch in row_chars if ch.get("text", "").strip()
                        )
                        continue

                    has_overlap = row_has_stream_overlap(row_chars)
                    missing_cells = (
                        len(raw_row) != expected_cols
                        or any(c is None or not collapse_ws(c) for c in raw_row)
                    )

                    if has_overlap or missing_cells:
                        if col_bounds is None:
                            raise ValueError(
                                f"{fname} p{pidx} r{ridx}: recovery needed without col_bounds"
                            )
                        cells = extract_row_from_stream_chars(row_chars, col_bounds)
                        if has_overlap:
                            deinterleaved_overlap_rows += 1
                        else:
                            recovered_border_rows += 1
                    else:
                        cells = [collapse_ws(c) for c in raw_row]

                    if not any(cells):
                        continue

                    for c in cells:
                        extracted_char_stream.extend(ch for ch in c if not ch.isspace())

                    cmap = schema["cols"]
                    if schema["format"] == "B_CYRILLIC_5":
                        raw_id = cells[cmap["student_id"]]
                        full_name = cells[cmap["full_name"]]
                        group = cells[cmap["group"]]
                        faculty = cells[cmap["faculty"]]
                        year = ""
                        tokens = full_name.split()
                        surname = tokens[0] if len(tokens) >= 1 else ""
                        first_name = tokens[1] if len(tokens) >= 2 else ""
                        patronymic = " ".join(tokens[2:]) if len(tokens) >= 3 else ""
                    else:
                        raw_id = cells[cmap["student_id"]]
                        group = cells[cmap["group"]]
                        year = cells[cmap["year"]]
                        surname = cells[cmap["surname"]]
                        first_name = cells[cmap["first_name"]]
                        faculty = ""
                        patronymic = ""
                        full_name = collapse_ws(f"{surname} {first_name}")

                    student_id = normalize_student_id(raw_id)
                    if not student_id or not full_name:
                        raise ValueError(
                            f"{fname} p{pidx} r{ridx}: incomplete student row "
                            f"(id_present={bool(student_id)}, name_present={bool(full_name)})"
                        )

                    records.append(
                        {
                            "student_id": student_id,
                            "full_name": full_name,
                            "surname": surname,
                            "first_name": first_name,
                            "patronymic": patronymic,
                            "group": group,
                            "faculty": faculty,
                            "year": year,
                            "source_file": fname,
                        }
                    )

            # Character-level completeness audit for the page (every non-space char on the
            # page must be accounted for in either headers or extracted table cells!).
            page_non_ws = Counter(
                ch["text"] for ch in page_chars if ch.get("text", "").strip()
            )
            accounted = Counter(extracted_char_stream) + Counter(header_char_stream)
            missing_chars = page_non_ws - accounted
            extra_chars = accounted - page_non_ws
            if missing_chars or extra_chars:
                word_audit_issues.append(
                    {
                        "page": pidx,
                        "missing_count": sum(missing_chars.values()),
                        "extra_count": sum(extra_chars.values()),
                        "missing_sample": dict(list(missing_chars.items())[:8]),
                        "extra_sample": dict(list(extra_chars.items())[:8]),
                    }
                )

    # Cross-check extracted student row count against pypdf raw line count
    reader = PdfReader(fpath)
    pypdf_nonempty_lines = sum(
        len([ln for ln in (p.extract_text() or "").splitlines() if ln.strip()])
        for p in reader.pages
    )
    expected_from_pypdf = pypdf_nonempty_lines - header_count

    return {
        "file": fname,
        "pages": pages_count,
        "zero_text_pages": zero_text_pages,
        "format": schema["format"] if schema else "UNKNOWN",
        "headers": header_count,
        "extracted_count": len(records),
        "pypdf_expected_count": expected_from_pypdf,
        "recovered_border_rows": recovered_border_rows,
        "deinterleaved_overlap_rows": deinterleaved_overlap_rows,
        "char_audit_issues": word_audit_issues,
        "records": records,
    }


def record_richness(rec: dict[str, Any]) -> tuple[int, int, int]:
    """Rank record completeness for deduplication (higher is richer)."""
    non_empty_meta = sum(
        1
        for k in ("full_name", "surname", "first_name", "patronymic", "group", "faculty", "year")
        if rec.get(k)
    )
    has_patronymic = 1 if rec.get("patronymic") else 0
    return (non_empty_meta, has_patronymic, len(rec.get("full_name", "")))


def deduplicate_students(
    raw_records: list[dict[str, Any]],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]]]:
    """Deduplicate records by normalized student_id, keeping the richest record."""
    grouped: dict[str, list[dict[str, Any]]] = defaultdict(list)
    order: list[str] = []

    for rec in raw_records:
        sid = rec["student_id"]
        if sid not in grouped:
            order.append(sid)
        grouped[sid].append(rec)

    deduped: list[dict[str, Any]] = []
    exact_dups: list[dict[str, Any]] = []
    conflicting_dups: list[dict[str, Any]] = []

    for sid in order:
        items = grouped[sid]
        if len(items) == 1:
            deduped.append(items[0])
            continue

        # Select richest record (ties preserve first occurrence)
        best = max(items, key=record_richness)
        deduped.append(best)

        distinct_names = {re.sub(r"\s+", " ", i["full_name"]).upper() for i in items}
        dup_info = {
            "student_id": sid,
            "count": len(items),
            "source_files": [i["source_file"] for i in items],
            "groups": [i["group"] for i in items],
            "kept_source_file": best["source_file"],
            "kept_name_len": len(best["full_name"]),
        }
        if len(distinct_names) == 1:
            exact_dups.append(dup_info)
        else:
            dup_info["distinct_name_count"] = len(distinct_names)
            conflicting_dups.append(dup_info)

    return deduped, exact_dups, conflicting_dups


def extract_all(
    source_dir: str, output_path: str, strict: bool = True
) -> dict[str, Any]:
    if not os.path.isdir(source_dir):
        raise FileNotFoundError(f"Source directory not found: {source_dir}")

    pdf_files = sorted(
        f for f in os.listdir(source_dir) if f.lower().endswith(".pdf")
    )
    if not pdf_files:
        raise RuntimeError(f"No PDF files found in {source_dir}")

    raw_records: list[dict[str, Any]] = []
    file_reports: list[dict[str, Any]] = []
    errors: list[str] = []

    for fname in pdf_files:
        fpath = os.path.join(source_dir, fname)
        report = parse_pdf_file(fpath)
        raw_records.extend(report["records"])

        if report["zero_text_pages"]:
            errors.append(f"{fname}: scanned/empty pages {report['zero_text_pages']}")
        if report["extracted_count"] != report["pypdf_expected_count"]:
            errors.append(
                f"{fname}: count mismatch extracted={report['extracted_count']} "
                f"vs pypdf-headers={report['pypdf_expected_count']}"
            )
        if report["char_audit_issues"]:
            errors.append(f"{fname}: char audit issues {report['char_audit_issues']}")

        file_reports.append(
            {k: v for k, v in report.items() if k != "records"}
        )

    if strict and errors:
        raise RuntimeError("Strict verification failed:\n  - " + "\n  - ".join(errors))

    students, exact_dups, conflicting_dups = deduplicate_students(raw_records)

    payload = {
        "generated_at": datetime.now(timezone.utc)
        .replace(microsecond=0)
        .isoformat()
        .replace("+00:00", "Z"),
        "source_dir": source_dir,
        "total_files": len(pdf_files),
        "total_students": len(students),
        "students": students,
    }

    out_dir = os.path.dirname(os.path.abspath(output_path))
    os.makedirs(out_dir, exist_ok=True)
    tmp_path = output_path + ".tmp"
    with open(tmp_path, "w", encoding="utf-8", newline="\n") as fh:
        json.dump(payload, fh, ensure_ascii=False, indent=2)
        fh.write("\n")
    os.replace(tmp_path, output_path)

    return {
        "output_path": output_path,
        "total_files": len(pdf_files),
        "raw_rows": len(raw_records),
        "total_students": len(students),
        "exact_duplicates": exact_dups,
        "conflicting_duplicates": conflicting_dups,
        "file_reports": file_reports,
        "errors": errors,
    }


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")

    parser = argparse.ArgumentParser(
        description="Extract and verify authorized student records from PDF rosters."
    )
    parser.add_argument(
        "--source-dir",
        default=DEFAULT_SOURCE_DIR,
        help=f"Directory containing PDF rosters (default: {DEFAULT_SOURCE_DIR})",
    )
    parser.add_argument(
        "--output",
        default=DEFAULT_OUTPUT_PATH,
        help=f"Output JSON file path (default: {DEFAULT_OUTPUT_PATH})",
    )
    parser.add_argument(
        "--no-strict",
        action="store_true",
        help="Do not abort on cross-check mismatches (still reported in stdout).",
    )
    args = parser.parse_args()

    summary = extract_all(
        source_dir=args.source_dir,
        output_path=args.output,
        strict=not args.no_strict,
    )

    print(
        f"Extracted {summary['total_students']} unique students "
        f"({summary['raw_rows']} raw rows) from {summary['total_files']} PDFs -> "
        f"{summary['output_path']}"
    )
    print("\nPer-file verification:")
    for rep in summary["file_reports"]:
        print(
            f"  {rep['file']:28s} | fmt={rep['format']:12s} | pg={rep['pages']:2d} | "
            f"hdr={rep['headers']} | rows={rep['extracted_count']:4d} "
            f"(pypdf={rep['pypdf_expected_count']:4d}) | "
            f"border_recov={rep['recovered_border_rows']:3d} | "
            f"overlap_fix={rep['deinterleaved_overlap_rows']:2d} | "
            f"char_audit_err={len(rep['char_audit_issues'])}"
        )

    if summary["exact_duplicates"]:
        print(f"\nExact duplicate IDs deduplicated ({len(summary['exact_duplicates'])}):")
        for d in summary["exact_duplicates"]:
            print(f"  - {d['student_id']} (x{d['count']} in {d['source_files']})")

    if summary["conflicting_duplicates"]:
        print(
            f"\nWARNING: Conflicting duplicate IDs deduplicated "
            f"({len(summary['conflicting_duplicates'])}):"
        )
        for d in summary["conflicting_duplicates"]:
            print(
                f"  - {d['student_id']} (x{d['count']}, "
                f"{d['distinct_name_count']} distinct names in {d['source_files']}, "
                f"kept richest record from {d['kept_source_file']})"
            )

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
