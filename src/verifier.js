'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_STUDENTS_FILE = path.join(__dirname, '..', 'data', 'students.json');

// Apostrophe / modifier-letter / quote variants commonly found in Uzbek/Latin/PDF text
const APOSTROPHE_REGEX = /['’‘`ʻʼ´′ʹʺˈˊ]/g;
// Separators (hyphens, dashes, slashes, punctuation) treated as token boundaries
const SEPARATOR_REGEX = /[-‐‑‒–—―.,;:!?/\\()[\]{}"“”«»_]+/g;

// Special non-decomposing Latin characters
const SPECIAL_LATIN_MAP = {
  'Ł': 'L',
  'ł': 'l',
  'Ø': 'O',
  'ø': 'o',
  'Đ': 'D',
  'đ': 'd',
  'ß': 'SS',
  'İ': 'I',
  'ı': 'I'
};

// Uzbek & Russian Cyrillic -> Latin transliteration table (uppercase keys)
const CYRILLIC_TO_LATIN = {
  'А': 'A',
  'Б': 'B',
  'В': 'V',
  'Г': 'G',
  'Д': 'D',
  'Е': 'E',
  'Ё': 'YO',
  'Ж': 'J',
  'З': 'Z',
  'И': 'I',
  'Й': 'Y',
  'К': 'K',
  'Л': 'L',
  'М': 'M',
  'Н': 'N',
  'О': 'O',
  'П': 'P',
  'Р': 'R',
  'С': 'S',
  'Т': 'T',
  'У': 'U',
  'Ф': 'F',
  'Х': 'X',
  'Ц': 'TS',
  'Ч': 'CH',
  'Ш': 'SH',
  'Щ': 'SH',
  'Ъ': '',
  'Ы': 'I',
  'Ь': '',
  'Э': 'E',
  'Ю': 'YU',
  'Я': 'YA',
  // Uzbek-specific Cyrillic letters
  'Ў': 'O',
  'Қ': 'Q',
  'Ғ': 'G',
  'Ҳ': 'H'
};

// Patronymic particle canonicalization (Uzbek O'g'li / Og'li / Ogli / Ug'li / Ugli / Qizi)
const PATRONYMIC_ALIASES = {
  UGLI: 'OGLI',
  OGLI: 'OGLI',
  KIZI: 'QIZI',
  QIZI: 'QIZI'
};

/**
 * Normalize a student ID: trim, strip all internal whitespace, uppercase.
 * Student ID matching itself remains STRICT (exact match after normalization).
 * Examples: " u12345 " -> "U12345", "ad 12345" -> "AD12345"
 */
function normalizeStudentId(raw) {
  if (raw === null || raw === undefined) return '';
  return String(raw).replace(/\s+/g, '').toUpperCase();
}

/**
 * Normalize and strictly validate an Uzbekistan phone number (+998 followed by 9 digits).
 * Telegram Bot API may deliver `contact.phone_number` either with a leading "+"
 * ("+998901234567") or without it ("998901234567").
 * Returns canonical E.164 "+998XXXXXXXXX" when valid, or null for any foreign/invalid number.
 */
function normalizeUzbekPhoneNumber(raw) {
  if (raw === null || raw === undefined) return null;
  let cleaned = String(raw).trim().replace(/[\s\-()]+/g, '');
  if (!cleaned) return null;

  if (cleaned.startsWith('998') && !cleaned.startsWith('+')) {
    cleaned = `+${cleaned}`;
  }

  if (!/^\+998\d{9}$/.test(cleaned)) {
    return null;
  }
  return cleaned;
}

function isValidUzbekPhoneNumber(raw) {
  return normalizeUzbekPhoneNumber(raw) !== null;
}

/**
 * Transliterate Cyrillic characters (Russian & Uzbek Cyrillic) into Latin uppercase.
 */
function transliterateCyrillic(str) {
  let out = '';
  for (const ch of str) {
    const upper = ch.toUpperCase();
    if (Object.prototype.hasOwnProperty.call(CYRILLIC_TO_LATIN, upper)) {
      out += CYRILLIC_TO_LATIN[upper];
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Normalize a full/partial name into an array of canonical uppercase Latin tokens.
 * - Case-insensitive
 * - Transliterates Uzbek/Russian Cyrillic into Latin
 * - Unifies & strips all apostrophe variants (so O'G'LI == OG'LI == OGLI, O'KTAMOV == OKTAMOV)
 * - Unifies Unicode diacritics (e.g., Õ -> O, Í -> I, Ğ -> G, Ö -> O, Ş -> S, Ç -> C)
 * - Replaces hyphens/punctuation with spaces
 * - Canonicalizes Uzbek patronymic particles (UG'LI / UGLI / O'G'LI / OG'LI -> OGLI, KIZI -> QIZI)
 */
function normalizeNameTokens(raw) {
  if (raw === null || raw === undefined) return [];
  let str = String(raw).trim();
  if (!str) return [];

  // Map special non-decomposing Latin characters first
  str = str.replace(/[ŁłØøĐđßİı]/g, (ch) => SPECIAL_LATIN_MAP[ch] || ch);

  // Transliterate Cyrillic BEFORE NFKD (so Й, Ё, Ў, Қ, Ғ, Ҳ convert cleanly)
  str = transliterateCyrillic(str);

  // Decompose diacritics (e.g., Õ -> O + combining tilde, Í -> I + combining acute) and strip combining marks
  str = str.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');

  // Strip all apostrophe/quote variants inside words
  str = str.replace(APOSTROPHE_REGEX, '');

  // Replace hyphens and punctuation with spaces
  str = str.replace(SEPARATOR_REGEX, ' ');

  // Uppercase, split on whitespace, filter empties, canonicalize patronymic particles
  const tokens = str
    .toUpperCase()
    .split(/\s+/)
    .filter(Boolean)
    .map((tok) => PATRONYMIC_ALIASES[tok] || tok);

  return tokens;
}

/**
 * Produce a transliteration-tolerant phonetic key for a single normalized uppercase Latin token.
 * Collapses common Uzbek / Russian / English Latin spelling differences:
 * - KH / X / H -> H       (XADICHA == KHADICHA == HADICHA, BAXTIYOR == BAKHTIYOR == BAHTIYOR)
 * - Q / K -> K            (QODIROV == KODIROV, QAHRAMON == KAHRAMON)
 * - DJ / ZH / DZ / J -> J (DJALILOV == JALILOV, XODJAEVA == XOJAEVA)
 * - GH -> G, PH -> F, TS -> S, W -> V
 * - Intervocalic Y glide  (ALIEV == ALIYEV, BOQIEVA == BOKIYEVA, JO'RABOYEV == JO'RABOEV)
 * - Repeated letters      (MUHAMMAD == MUHAMAD, ABDULLAEV == ABDULAEV)
 */
function phoneticKey(token) {
  let s = String(token || '').toUpperCase();
  if (!s) return '';

  // Digraphs first
  s = s
    .replace(/KH/g, 'H')
    .replace(/DJ/g, 'J')
    .replace(/ZH/g, 'J')
    .replace(/DZ/g, 'J')
    .replace(/GH/g, 'G')
    .replace(/PH/g, 'F')
    .replace(/TS/g, 'S');

  // Single-letter transliteration equivalents
  s = s
    .replace(/X/g, 'H')
    .replace(/Q/g, 'K')
    .replace(/W/g, 'V');

  // Russian/Uzbek glide Y between vowels (e.g., AYEV->AEV, IYEVA->IEVA, OYEV->OEV, IYOR->IOR)
  s = s.replace(/([AEIOU])Y([AEIOU])/g, '$1$2');

  // Collapse repeated consecutive letters (LL->L, MM->M, DD->D, etc.)
  s = s.replace(/(.)\1+/g, '$1');

  return s;
}

/**
 * Optimal String Alignment (Damerau-Levenshtein) edit distance.
 * Counts insertion, deletion, substitution, and adjacent transposition each as cost 1.
 */
function damerauLevenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  if (a === b) return 0;

  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i += 1) dp[i][0] = i;
  for (let j = 0; j <= n; j += 1) dp[0][j] = j;

  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let val = Math.min(
        dp[i - 1][j] + 1,      // deletion
        dp[i][j - 1] + 1,      // insertion
        dp[i - 1][j - 1] + cost // substitution
      );
      if (
        i > 1 &&
        j > 1 &&
        a[i - 1] === b[j - 2] &&
        a[i - 2] === b[j - 1]
      ) {
        val = Math.min(val, dp[i - 2][j - 2] + 1); // adjacent transposition
      }
      dp[i][j] = val;
    }
  }
  return dp[m][n];
}

/**
 * Compute match cost between a user token and a student dataset token.
 * Returns 0 for exact or exact-transliteration matches, a small integer for allowed typos,
 * or Infinity if the tokens are too dissimilar.
 */
function tokenMatchCost(userTok, targetTok) {
  if (!userTok || !targetTok) return Infinity;
  if (userTok === targetTok) return 0;

  const pUser = phoneticKey(userTok);
  const pTarget = phoneticKey(targetTok);
  if (pUser === pTarget) return 0;

  const rawDist = damerauLevenshtein(userTok, targetTok);
  const phonDist = damerauLevenshtein(pUser, pTarget);
  const dist = Math.min(rawDist, phonDist);

  const maxLen = Math.max(pUser.length, pTarget.length);
  const minLen = Math.min(pUser.length, pTarget.length);

  let maxAllowed = 0;
  if (maxLen <= 3) {
    maxAllowed = 0; // Very short names (e.g. YAN, RUI, SUN, PAK) require exact/phonetic match
  } else if (maxLen <= 6) {
    maxAllowed = minLen >= 3 ? 1 : 0; // Up to 1 small typo (e.g. SARVAR <-> SARVR, XUSAN <-> HUSAN)
  } else if (maxLen <= 10) {
    maxAllowed = minLen >= 5 ? 2 : 1; // Up to 2 small typos on medium-length names
  } else {
    maxAllowed = Math.min(3, Math.floor(maxLen * 0.25)); // Long surnames/patronymics: up to 3 edits
  }

  return dist <= maxAllowed ? dist : Infinity;
}

/**
 * Load students.json and build an indexed lookup structure.
 */
function loadStudents(filePath = DEFAULT_STUDENTS_FILE) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const data = JSON.parse(raw);
  const list = Array.isArray(data) ? data : (Array.isArray(data.students) ? data.students : []);

  const byId = new Map();
  for (const record of list) {
    const id = normalizeStudentId(record.student_id);
    if (!id) continue;
    byId.set(id, {
      ...record,
      student_id: id
    });
  }

  return {
    generated_at: data.generated_at || null,
    source_dir: data.source_dir || null,
    total_files: data.total_files || 0,
    total_students: byId.size,
    students: Array.from(byId.values()),
    byId
  };
}

/**
 * Resolve a student record from either a loaded dataset object, a Map, or an Array.
 */
function lookupStudent(studentsSource, normalizedId) {
  if (!normalizedId || !studentsSource) return null;
  if (studentsSource instanceof Map) {
    return studentsSource.get(normalizedId) || null;
  }
  if (studentsSource.byId instanceof Map) {
    return studentsSource.byId.get(normalizedId) || null;
  }
  const arr = Array.isArray(studentsSource)
    ? studentsSource
    : (Array.isArray(studentsSource.students) ? studentsSource.students : []);
  return arr.find((s) => normalizeStudentId(s.student_id) === normalizedId) || null;
}

/**
 * Extract alternative required surname token lists when a surname contains
 * parenthesized aliases (e.g., "SURNAME1 (SURNAME2)" -> [["SURNAME1"], ["SURNAME2"]]).
 */
function getSurnameRequirementOptions(surnameRaw) {
  const raw = String(surnameRaw || '').trim();
  if (!raw) return [];

  if (/\([^)]+\)/.test(raw)) {
    const outside = normalizeNameTokens(raw.replace(/\([^)]*\)/g, ' '));
    const insideMatches = [];
    const parenRegex = /\(([^)]+)\)/g;
    let m;
    while ((m = parenRegex.exec(raw)) !== null) {
      const toks = normalizeNameTokens(m[1]);
      if (toks.length > 0) insideMatches.push(toks);
    }

    const options = [];
    if (outside.length > 0) options.push(outside);
    for (const toks of insideMatches) options.push(toks);
    if (options.length > 0) return options;
  }

  const normal = normalizeNameTokens(raw);
  return normal.length > 0 ? [normal] : [];
}

/**
 * Map a list of required token strings onto distinct indices in `allowedTokens`.
 * Returns an array of indices (or null if not all required tokens exist in allowedTokens).
 */
function resolveRequiredIndices(requiredTokens, allowedTokens) {
  const used = new Set();
  const indices = [];
  for (const req of requiredTokens) {
    const idx = allowedTokens.findIndex((t, i) => !used.has(i) && t === req);
    if (idx === -1) return null;
    used.add(idx);
    indices.push(idx);
  }
  return indices;
}

/**
 * Minimum-cost bipartite matching between `userTokens` and `allowedTokens` such that:
 * - Each matched user token maps to a distinct allowed token with finite `tokenMatchCost`.
 * - Every index in `requiredIndices` is matched by some user token.
 * - At most `maxExtraUserTokens` user tokens are left unmatched (used only when the
 *   dataset record has no patronymic column and the student typed their patronymic).
 *
 * Because names have at most ~2-6 tokens, exact backtracking search is instantaneous.
 */
function findBestTokenAssignment(userTokens, allowedTokens, requiredIndices, maxExtraUserTokens) {
  const U = userTokens.length;
  const S = allowedTokens.length;
  if (U < requiredIndices.length || U > S + maxExtraUserTokens) {
    return null;
  }

  // Precompute cost matrix
  const costMatrix = Array.from({ length: U }, (_, i) =>
    Array.from({ length: S }, (_, j) => tokenMatchCost(userTokens[i], allowedTokens[j]))
  );

  // Quick check: every required student token must have at least one compatible user token
  for (const reqIdx of requiredIndices) {
    let anyMatch = false;
    for (let i = 0; i < U; i += 1) {
      if (costMatrix[i][reqIdx] < Infinity) {
        anyMatch = true;
        break;
      }
    }
    if (!anyMatch) return null;
  }

  const requiredSet = new Set(requiredIndices);
  const usedStudent = new Array(S).fill(false);
  let best = null;

  function dfs(uIdx, unmatchedCount, matchedCount, totalCost, reqMatchedCount, matchedTargetLenSum) {
    // Prune if remaining user tokens can't satisfy remaining required tokens
    const remainingUser = U - uIdx;
    if (reqMatchedCount + remainingUser < requiredIndices.length) return;
    if (best && totalCost >= best.totalCost) return;

    if (uIdx === U) {
      if (reqMatchedCount !== requiredIndices.length) return;
      best = { totalCost, matchedCount, unmatchedCount, matchedTargetLenSum };
      return;
    }

    // Branch 1: match userTokens[uIdx] to any unused compatible student token
    for (let sIdx = 0; sIdx < S; sIdx += 1) {
      if (usedStudent[sIdx]) continue;
      const c = costMatrix[uIdx][sIdx];
      if (c === Infinity) continue;

      usedStudent[sIdx] = true;
      dfs(
        uIdx + 1,
        unmatchedCount,
        matchedCount + 1,
        totalCost + c,
        reqMatchedCount + (requiredSet.has(sIdx) ? 1 : 0),
        matchedTargetLenSum + phoneticKey(allowedTokens[sIdx]).length
      );
      usedStudent[sIdx] = false;
    }

    // Branch 2: leave userTokens[uIdx] unmatched (only when extra patronymic tokens are allowed)
    if (unmatchedCount < maxExtraUserTokens) {
      dfs(
        uIdx + 1,
        unmatchedCount + 1,
        matchedCount,
        totalCost,
        reqMatchedCount,
        matchedTargetLenSum
      );
    }
  }

  dfs(0, 0, 0, 0, 0, 0);
  if (!best) return null;

  // Guard combined edit budget across the whole matched name so unrelated names don't slip through
  const maxCombinedCost =
    best.matchedCount === 2 && best.matchedTargetLenSum <= 12
      ? 2
      : Math.min(4, best.matchedCount * 2);

  if (best.totalCost > maxCombinedCost) {
    return null;
  }

  return best;
}

/**
 * Evaluate whether `userTokens` matches a specific representation of a student's name fields
 * (with transliteration equivalence and small-typo tolerance).
 */
function matchesRepresentation(userTokens, fullRaw, surnameRaw, firstNameRaw, patronymicRaw) {
  const fullTokens = normalizeNameTokens(fullRaw || '');
  const surnameTokens = normalizeNameTokens(surnameRaw || '');
  const firstNameTokens = normalizeNameTokens(firstNameRaw || '');
  const patronymicTokens = normalizeNameTokens(patronymicRaw || '');

  // Allowed pool: full_name tokens, or combined structured fields if full_name is missing
  const combinedStructured = [...surnameTokens, ...firstNameTokens, ...patronymicTokens];
  const allowedTokens = fullTokens.length >= combinedStructured.length ? fullTokens : combinedStructured;

  if (allowedTokens.length === 0) return null;

  // If the dataset record lacks a patronymic (Format A PDFs), allow up to 2 extra
  // trailing/unmatched tokens (e.g. "Rustamovna" or "Botir o'g'li") once surname + given name match.
  const hasPatronymic = patronymicTokens.length > 0;
  const maxExtraUserTokens = hasPatronymic ? 0 : 2;

  // Build candidate required-token index sets
  const requiredOptions = [];
  const surnameOptions = getSurnameRequirementOptions(surnameRaw);
  if (surnameOptions.length > 0 && firstNameTokens.length > 0) {
    const primaryGiven = firstNameTokens[0];
    for (const sToks of surnameOptions) {
      const idxList = resolveRequiredIndices([...sToks, primaryGiven], allowedTokens);
      if (idxList) requiredOptions.push(idxList);
    }
  }
  if (requiredOptions.length === 0) {
    const fallbackIndices = allowedTokens.length >= 2 ? [0, 1] : [0];
    requiredOptions.push(fallbackIndices);
  }

  let bestMatch = null;
  for (const reqIndices of requiredOptions) {
    const res = findBestTokenAssignment(userTokens, allowedTokens, reqIndices, maxExtraUserTokens);
    if (res && (!bestMatch || res.totalCost < bestMatch.totalCost)) {
      bestMatch = res;
    }
  }

  return bestMatch;
}

/**
 * Collapse hyphens inside words (e.g., "AL-VALI" -> "ALVALI")
 * to support users typing hyphenated names without spaces or hyphens.
 */
function collapseHyphens(raw) {
  return String(raw || '').replace(/[-‐‑‒–—―]+/g, '');
}

/**
 * Generate single adjacent-pair merged variants of a token array
 * (e.g. ["ABDUL", "AZIZ", "OLMASOV"] -> [["ABDULAZIZ", "OLMASOV"], ["ABDUL", "AZIZOLMASOV"]]).
 * Keeps at least 2 tokens so single-word guesses can never bypass verification.
 */
function generateAdjacentMergedVariants(tokens) {
  const variants = [];
  if (tokens.length < 3) return variants;
  for (let i = 0; i < tokens.length - 1; i += 1) {
    const merged = [
      ...tokens.slice(0, i),
      tokens[i] + tokens[i + 1],
      ...tokens.slice(i + 2)
    ];
    if (merged.length >= 2) {
      variants.push(merged);
    }
  }
  return variants;
}

/**
 * Verify (inputStudentId, inputFullName) against the student dataset.
 *
 * Rules:
 * 1. Exact normalized student_id match required (IDs in dataset are authoritative).
 * 2. At least 2 normalized name tokens from user (rejects 1-word guesses).
 * 3. Order-independent matching with Cyrillic/Latin transliteration, Uzbek spelling equivalence,
 *    and small-typo (Damerau-Levenshtein) tolerance:
 *    - Must cover the student's surname token(s) and primary given name token.
 *    - Supports optional patronymics (omitted when present in PDF, or supplied when absent in Format A PDFs).
 *    - Supports parenthesized alternate surnames, hyphenated/joined forms, and split/joined compound names.
 */
function verifyStudent(studentsSource, inputStudentId, inputFullName) {
  const normalizedId = normalizeStudentId(inputStudentId);
  if (!normalizedId) {
    return { ok: false, reason: 'EMPTY_ID', normalizedId: '' };
  }

  const userTokens = normalizeNameTokens(inputFullName);
  if (userTokens.length === 0) {
    return { ok: false, reason: 'EMPTY_NAME', normalizedId };
  }
  if (userTokens.length < 2) {
    return { ok: false, reason: 'NAME_TOO_SHORT', normalizedId };
  }

  const student = lookupStudent(studentsSource, normalizedId);
  if (!student) {
    return { ok: false, reason: 'ID_NOT_FOUND', normalizedId };
  }

  // 1. Standard fuzzy/transliteration match (hyphens normalized to spaces)
  const matchedStandard = matchesRepresentation(
    userTokens,
    student.full_name,
    student.surname,
    student.first_name,
    student.patronymic
  );

  if (matchedStandard) {
    return {
      ok: true,
      reason: 'MATCHED',
      normalizedId,
      student,
      fuzzy: matchedStandard.totalCost > 0
    };
  }

  // 2. Fallback: hyphen-joined variant (e.g., "Al-Vali" typed as "Alvali" or vice versa)
  const hasHyphen =
    /[-‐‑‒–—―]/.test(String(student.full_name || '')) ||
    /[-‐‑‒–—―]/.test(String(inputFullName || ''));
  if (hasHyphen) {
    const joinedUserTokens = normalizeNameTokens(collapseHyphens(inputFullName));
    if (joinedUserTokens.length >= 2) {
      const matchedHyphen = matchesRepresentation(
        joinedUserTokens,
        collapseHyphens(student.full_name),
        collapseHyphens(student.surname),
        collapseHyphens(student.first_name),
        collapseHyphens(student.patronymic)
      );
      if (matchedHyphen) {
        return {
          ok: true,
          reason: 'MATCHED',
          normalizedId,
          student,
          fuzzy: matchedHyphen.totalCost > 0
        };
      }
    }
  }

  // 3. Fallback: split compound name typed by user (e.g., "Abdul Aziz Aliev" for "ALIEV ABDULAZIZ")
  // Only consider merging an adjacent pair when the merged token actually matches a student token
  // (prevents gluing two unrelated extra tokens together to slip past extra-token limits).
  const studentFullTokens = normalizeNameTokens(student.full_name || '');
  if (userTokens.length >= 3) {
    for (let i = 0; i < userTokens.length - 1; i += 1) {
      const mergedTok = userTokens[i] + userTokens[i + 1];
      const matchesAnyStudentToken = studentFullTokens.some(
        (st) => tokenMatchCost(mergedTok, st) < Infinity
      );
      if (!matchesAnyStudentToken) continue;

      const mergedUser = [
        ...userTokens.slice(0, i),
        mergedTok,
        ...userTokens.slice(i + 2)
      ];
      if (mergedUser.length < 2) continue;

      const matchedMergedUser = matchesRepresentation(
        mergedUser,
        student.full_name,
        student.surname,
        student.first_name,
        student.patronymic
      );
      if (matchedMergedUser) {
        return {
          ok: true,
          reason: 'MATCHED',
          normalizedId,
          student,
          fuzzy: true
        };
      }
    }
  }

  // 4. Fallback: joined compound name typed by user (e.g., "Alvali Jasur" for "AL VALI JASUR")
  for (const mergedStudent of generateAdjacentMergedVariants(studentFullTokens)) {
    const mergedFull = mergedStudent.join(' ');
    const matchedMergedStudent = matchesRepresentation(
      userTokens,
      mergedFull,
      mergedStudent[0],
      mergedStudent[1],
      mergedStudent.slice(2).join(' ')
    );
    if (matchedMergedStudent) {
      return {
        ok: true,
        reason: 'MATCHED',
        normalizedId,
        student,
        fuzzy: true
      };
    }
  }

  return { ok: false, reason: 'NAME_MISMATCH', normalizedId };
}

module.exports = {
  DEFAULT_STUDENTS_FILE,
  loadStudents,
  normalizeStudentId,
  normalizeUzbekPhoneNumber,
  isValidUzbekPhoneNumber,
  normalizeNameTokens,
  phoneticKey,
  damerauLevenshtein,
  tokenMatchCost,
  verifyStudent
};
