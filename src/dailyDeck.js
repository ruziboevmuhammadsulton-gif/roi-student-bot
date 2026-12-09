'use strict';

const crypto = require('crypto');
const { DEFAULT_TIMEZONE, DEFAULT_RESET_HOUR, getDateInTimezone } = require('./storage');

const EPOCH_DAY_UTC_MS = Date.UTC(2026, 0, 1);
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Convert a YYYY-MM-DD day key into an integer day offset from 2026-01-01.
 */
function dayKeyToNumber(dayKey) {
  const [y, m, d] = String(dayKey).split('-').map((x) => Number.parseInt(x, 10));
  const ms = Date.UTC(y, m - 1, d);
  return Math.floor((ms - EPOCH_DAY_UTC_MS) / MS_PER_DAY);
}

/**
 * Deterministic cryptographic PRNG (SHA-256 counter stream) returning floats in [0, 1).
 */
function createSeededRng(seedString) {
  let counter = 0;
  return function nextRandom() {
    const hash = crypto
      .createHash('sha256')
      .update(`${seedString}:${counter++}`)
      .digest();
    // Use top 48 bits for uniform precision in [0, 1)
    const int48 = hash.readUIntBE(0, 6);
    return int48 / 0x1000000000000;
  };
}

/**
 * Deterministic Fisher-Yates shuffle returning a new array.
 */
function seededShuffle(items, seedString) {
  const rng = createSeededRng(seedString);
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

/**
 * Create a shared daily question deck:
 * - Rotates daily at `resetHour:00` in `timeZone` (default: 13:00 Asia/Tashkent).
 * - Everyone taking the exam on the same exam day gets the EXACT same daily questions.
 * - Cycles randomly through ALL questions in `questionPool` before repeating, then
 *   reshuffles a fresh full random cycle so every question gets used again.
 * - Never duplicates a question within the same day, while allowing consecutive days
 *   across a cycle boundary to occasionally share a question.
 * - Completely stateless/deterministic from (seed, questionPool, examDayKey) so it
 *   survives server restarts identically.
 */
function createDailyQuestionDeck({
  questionPool,
  dailyLimit = 10,
  timeZone = DEFAULT_TIMEZONE,
  resetHour = DEFAULT_RESET_HOUR,
  seed = 'roi-chem-daily-deck-v1'
}) {
  if (!Array.isArray(questionPool) || questionPool.length === 0) {
    throw new Error('createDailyQuestionDeck requires a non-empty questionPool.');
  }

  // Canonical sort by ID so pool ordering is identical across restarts
  const canonicalPool = [...questionPool].sort((a, b) =>
    String(a.id).localeCompare(String(b.id))
  );
  const poolSize = canonicalPool.length;
  const step = Math.max(1, Math.min(dailyLimit, poolSize));

  // Cache cycle permutations by cycle index (small, bounded per process)
  const cycleCache = new Map();

  function getCyclePermutation(cycleIndex) {
    if (cycleCache.has(cycleIndex)) {
      return cycleCache.get(cycleIndex);
    }

    const perm = seededShuffle(canonicalPool, `${seed}:cycle:${cycleIndex}`);

    // Prevent same-day duplicates when a single day straddles the boundary between
    // the end of cycle (cycleIndex - 1) and the start of cycle (cycleIndex).
    // Preserves a full bijection of all poolSize questions!
    if (cycleIndex > 0 && poolSize >= step) {
      const prevTailCount = (cycleIndex * poolSize) % step;
      if (prevTailCount > 0) {
        const needFromCurr = step - prevTailCount;
        const prevPerm = getCyclePermutation(cycleIndex - 1);
        const tailIds = new Set(
          prevPerm.slice(poolSize - prevTailCount).map((q) => String(q.id))
        );

        let swapCursor = needFromCurr;
        for (let i = 0; i < needFromCurr; i += 1) {
          if (tailIds.has(String(perm[i].id))) {
            while (swapCursor < poolSize && tailIds.has(String(perm[swapCursor].id))) {
              swapCursor += 1;
            }
            if (swapCursor < poolSize) {
              [perm[i], perm[swapCursor]] = [perm[swapCursor], perm[i]];
              swapCursor += 1;
            }
          }
        }
      }
    }

    // Keep cache compact
    if (cycleCache.size > 32) {
      cycleCache.clear();
    }
    cycleCache.set(cycleIndex, perm);
    return perm;
  }

  function getDailyQuestionsForDayKey(examDayKey, count = step) {
    const safeCount = Math.max(0, Math.min(count, step, poolSize));
    if (safeCount === 0) {
      return { examDayKey, cycleNumber: 1, questions: [] };
    }

    // Map dayKey -> non-negative day sequence index
    const rawDayNum = dayKeyToNumber(examDayKey);
    const daySeq = rawDayNum >= 0 ? rawDayNum : 0;
    const startPos = daySeq * step;
    const cycleIndex = Math.floor(startPos / poolSize);
    const offsetInCycle = startPos % poolSize;

    const permA = getCyclePermutation(cycleIndex);
    const firstPart = permA.slice(offsetInCycle, Math.min(offsetInCycle + safeCount, poolSize));

    let chosen = firstPart;
    if (firstPart.length < safeCount) {
      const permB = getCyclePermutation(cycleIndex + 1);
      const needed = safeCount - firstPart.length;
      chosen = [...firstPart, ...permB.slice(0, needed)];
    }

    return {
      examDayKey,
      cycleNumber: cycleIndex + 1,
      questions: chosen
    };
  }

  function getDailyQuestions(nowDate = new Date(), count = step) {
    const examDayKey = getDateInTimezone(nowDate, timeZone, resetHour);
    return getDailyQuestionsForDayKey(examDayKey, count);
  }

  return {
    poolSize,
    step,
    timeZone,
    resetHour,
    getDailyQuestionsForDayKey,
    getDailyQuestions
  };
}

module.exports = {
  dayKeyToNumber,
  createSeededRng,
  seededShuffle,
  createDailyQuestionDeck
};
