'use strict';

const fs = require('fs');
const path = require('path');
const { normalizeStudentId } = require('./verifier');

const DEFAULT_USERS_FILE = path.join(__dirname, '..', 'users.json');
const DEFAULT_PROGRESS_DIR = path.join(__dirname, '..', 'progress');
const DEFAULT_TIMEZONE = 'Asia/Tashkent';
const DEFAULT_RESET_HOUR = 13; // Daily reset at 13:00 Asia/Tashkent

function formatResetHour(resetHour = DEFAULT_RESET_HOUR) {
  const safe = Math.max(0, Math.min(23, Number.parseInt(resetHour, 10) || 0));
  return `${String(safe).padStart(2, '0')}:00`;
}

/**
 * Format a Date as YYYY-MM-DD exam-day key in the given IANA timezone (default: Asia/Tashkent).
 * When `resetHour` > 0 (e.g. 13 for 13:00), shifts the instant back by `resetHour` hours so
 * the day key rolls over cleanly at `resetHour:00` local time.
 */
function getDateInTimezone(date = new Date(), timeZone = DEFAULT_TIMEZONE, resetHour = 0) {
  const safeHour = Math.max(0, Math.min(23, Number.parseInt(resetHour, 10) || 0));
  const shifted = safeHour > 0 ? new Date(date.getTime() - safeHour * 60 * 60 * 1000) : date;
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  });
  const parts = formatter.formatToParts(shifted);
  const year = parts.find((p) => p.type === 'year').value;
  const month = parts.find((p) => p.type === 'month').value;
  const day = parts.find((p) => p.type === 'day').value;
  return `${year}-${month}-${day}`;
}

/**
 * Strictly validate that a Telegram user ID consists solely of ASCII digits.
 * Prevents path traversal in progress file lookups.
 */
function isValidNumericUserId(raw) {
  if (raw === null || raw === undefined) return false;
  return /^\d+$/.test(String(raw).trim());
}

/**
 * Atomically write UTF-8 text to a file via temporary file + rename.
 */
function atomicWriteFileSync(targetPath, content) {
  const dir = path.dirname(targetPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const unique = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 10)}`;
  const tmpPath = `${targetPath}.${unique}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch (_) {
      // ignore cleanup error
    }
    throw err;
  }
}

/**
 * Create a storage manager for users.json and progress/<userId>.txt.
 */
function createStorage(options = {}) {
  const usersFile = options.usersFile || DEFAULT_USERS_FILE;
  const progressDir = options.progressDir || DEFAULT_PROGRESS_DIR;
  const timeZone = options.timeZone || DEFAULT_TIMEZONE;
  const resetHour =
    options.resetHour !== undefined ? Number.parseInt(options.resetHour, 10) || 0 : DEFAULT_RESET_HOUR;

  function ensureProgressDir() {
    if (!fs.existsSync(progressDir)) {
      fs.mkdirSync(progressDir, { recursive: true });
    }
  }

  function getUsers() {
    if (!fs.existsSync(usersFile)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(usersFile, 'utf8'));
      return Array.isArray(parsed) ? parsed : [];
    } catch (err) {
      console.error('Error reading users file:', err);
      return [];
    }
  }

  function saveUsers(users) {
    atomicWriteFileSync(usersFile, JSON.stringify(users, null, 2));
  }

  function getUser(telegramId) {
    const users = getUsers();
    return users.find((u) => u.id === telegramId) || null;
  }

  function upsertUser(tgUser, extraFields = {}, now = new Date()) {
    const users = getUsers();
    const today = getDateInTimezone(now, timeZone, resetHour);
    const existingIndex = users.findIndex((u) => u.id === tgUser.id);

    const defaults = {
      id: tgUser.id,
      username: null,
      first_name: null,
      last_name: null,
      phone_number: null,
      verified: false,
      student_id: null,
      verified_full_name: null,
      student_group: null,
      student_faculty: null,
      verified_at: null,
      date_joined: now.toISOString(),
      questions_today: 0,
      last_quiz_date: today,
      total_solved: 0,
      total_correct: 0,
      is_allowed: false
    };

    const profileUpdates = {};
    if (tgUser.username !== undefined) profileUpdates.username = tgUser.username;
    if (tgUser.first_name !== undefined) profileUpdates.first_name = tgUser.first_name;
    if (tgUser.last_name !== undefined) profileUpdates.last_name = tgUser.last_name;
    if (tgUser.phone_number !== undefined) profileUpdates.phone_number = tgUser.phone_number;

    let record;
    if (existingIndex >= 0) {
      record = {
        ...defaults,
        ...users[existingIndex],
        ...profileUpdates,
        ...extraFields,
        id: tgUser.id
      };
      users[existingIndex] = record;
    } else {
      record = {
        ...defaults,
        ...profileUpdates,
        ...extraFields,
        id: tgUser.id
      };
      users.push(record);
    }

    saveUsers(users);
    return record;
  }

  function findUserByStudentId(studentId) {
    const norm = normalizeStudentId(studentId);
    if (!norm) return null;
    const users = getUsers();
    return (
      users.find(
        (u) => u.verified === true && u.student_id && normalizeStudentId(u.student_id) === norm
      ) || null
    );
  }

  function unlinkStudentId(studentId) {
    const norm = normalizeStudentId(studentId);
    if (!norm) return null;
    const users = getUsers();
    const idx = users.findIndex(
      (u) => u.student_id && normalizeStudentId(u.student_id) === norm
    );
    if (idx < 0) return null;

    const previous = { ...users[idx] };
    users[idx] = {
      ...users[idx],
      verified: false,
      student_id: null,
      verified_full_name: null,
      student_group: null,
      student_faculty: null,
      verified_at: null
    };
    saveUsers(users);
    return previous;
  }

  function syncDailyQuota(telegramId, now = new Date()) {
    const users = getUsers();
    const idx = users.findIndex((u) => u.id === telegramId);
    if (idx < 0) return null;

    const today = getDateInTimezone(now, timeZone, resetHour);
    if (users[idx].last_quiz_date !== today) {
      users[idx] = {
        ...users[idx],
        questions_today: 0,
        last_quiz_date: today
      };
      saveUsers(users);
    }
    return users[idx];
  }

  function recordAnswer(telegramId, isCorrect, now = new Date()) {
    const users = getUsers();
    const idx = users.findIndex((u) => u.id === telegramId);
    if (idx < 0) return null;

    const today = getDateInTimezone(now, timeZone, resetHour);
    const current = users[idx];
    const questionsToday = current.last_quiz_date === today ? (current.questions_today || 0) : 0;

    users[idx] = {
      ...current,
      last_quiz_date: today,
      questions_today: questionsToday + 1,
      total_solved: (current.total_solved || 0) + 1,
      total_correct: (current.total_correct || 0) + (isCorrect ? 1 : 0)
    };
    saveUsers(users);
    return users[idx];
  }

  function getProgressFilePath(userId) {
    const cleaned = String(userId).trim();
    if (!isValidNumericUserId(cleaned)) {
      throw new Error(`Invalid user ID: must be strictly numeric`);
    }
    return path.join(progressDir, `${cleaned}.txt`);
  }

  function logProgress(userId, questionId, isCorrect, now = new Date()) {
    const filePath = getProgressFilePath(userId);
    ensureProgressDir();
    const entry = `Question ID: ${questionId}, Time: ${now.toISOString()}, Correct: ${Boolean(isCorrect)}\n`;
    fs.appendFileSync(filePath, entry, 'utf8');
    return filePath;
  }

  function recordExamResults(telegramId, items, now = new Date(), opts = {}) {
    const safeItems = Array.isArray(items) ? items : [];
    const users = getUsers();
    const idx = users.findIndex((u) => u.id === telegramId);
    if (idx < 0) return null;

    const today = getDateInTimezone(now, timeZone, resetHour);
    const examDayKey = opts.quotaDayKey || today;
    const current = users[idx];
    const correctDelta = safeItems.reduce((sum, item) => sum + (item.isCorrect ? 1 : 0), 0);

    // If the student started an exam before 13:00 and submitted right after 13:00,
    // record their score without consuming the newly reset day's quota.
    const countsForCurrentDay = examDayKey === today;
    const existingTodayCount = current.last_quiz_date === today ? (current.questions_today || 0) : 0;
    const nextQuestionsToday = countsForCurrentDay
      ? existingTodayCount + safeItems.length
      : existingTodayCount;

    users[idx] = {
      ...current,
      last_quiz_date: today,
      questions_today: nextQuestionsToday,
      total_solved: (current.total_solved || 0) + safeItems.length,
      total_correct: (current.total_correct || 0) + correctDelta
    };
    saveUsers(users);

    if (safeItems.length > 0) {
      const filePath = getProgressFilePath(telegramId);
      ensureProgressDir();
      const iso = now.toISOString();
      const block = safeItems
        .map(
          (item) =>
            `Question ID: ${item.questionId}, Time: ${iso}, Correct: ${Boolean(item.isCorrect)}\n`
        )
        .join('');
      fs.appendFileSync(filePath, block, 'utf8');
    }

    return users[idx];
  }

  function getProgressText(userId) {
    const filePath = getProgressFilePath(userId);
    if (!fs.existsSync(filePath)) return null;
    return fs.readFileSync(filePath, 'utf8');
  }

  function getStats(now = new Date()) {
    const users = getUsers();
    const today = getDateInTimezone(now, timeZone, resetHour);
    const verifiedUsers = users.filter((u) => u.verified === true).length;
    const activeToday = users.filter(
      (u) => u.last_quiz_date === today && (u.questions_today || 0) > 0
    ).length;

    return {
      totalUsers: users.length,
      verifiedUsers,
      activeToday,
      today
    };
  }

  return {
    usersFile,
    progressDir,
    timeZone,
    resetHour,
    getUsers,
    saveUsers,
    getUser,
    upsertUser,
    findUserByStudentId,
    unlinkStudentId,
    syncDailyQuota,
    recordAnswer,
    recordExamResults,
    getProgressFilePath,
    logProgress,
    getProgressText,
    getStats
  };
}

module.exports = {
  DEFAULT_USERS_FILE,
  DEFAULT_PROGRESS_DIR,
  DEFAULT_TIMEZONE,
  DEFAULT_RESET_HOUR,
  formatResetHour,
  getDateInTimezone,
  isValidNumericUserId,
  atomicWriteFileSync,
  createStorage
};
