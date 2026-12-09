'use strict';

const { createClient } = require('@supabase/supabase-js');
const { normalizeStudentId, normalizeNameTokens } = require('./verifier');
const {
  DEFAULT_TIMEZONE,
  DEFAULT_RESET_HOUR,
  getDateInTimezone,
  isValidNumericUserId
} = require('./storage');

const PAGE_SIZE = 1000;

/**
 * Create a server-side Supabase client authenticated with the locked secret/service_role key.
 */
function createSupabaseClient({ url, secretKey }) {
  if (!url || !secretKey) {
    throw new Error('SUPABASE_URL and SUPABASE_SECRET_KEY are required for Supabase mode.');
  }
  return createClient(url, secretKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false
    }
  });
}

/**
 * Load all chemistry quiz questions from the locked `roi_chem_questions` table.
 */
async function loadQuestionsFromSupabase(supabase, tableName = 'roi_chem_questions') {
  const rows = [];
  let from = 0;

  while (true) {
    const { data, error } = await supabase
      .from(tableName)
      .select('id, question_text, options, correct_offset')
      .order('id', { ascending: true })
      .range(from, from + PAGE_SIZE - 1);

    if (error) {
      throw new Error(`Failed to load questions from Supabase (${tableName}): ${error.message}`);
    }
    if (!data || data.length === 0) break;

    rows.push(...data);
    if (data.length < PAGE_SIZE) break;
    from += PAGE_SIZE;
  }

  return rows.map((row) => ({
    id: row.id,
    text: row.question_text,
    options: Array.isArray(row.options) ? row.options : [],
    correctOffset: Number(row.correct_offset)
  }));
}

/**
 * Derive surname / first_name / patronymic fields from a single `full_name` string
 * so `verifier.js` can handle both 2-part and 3+-part names cleanly.
 */
function splitRosterFullName(fullName) {
  const cleaned = String(fullName || '').trim().replace(/\s+/g, ' ');
  const parts = cleaned ? cleaned.split(' ') : [];
  return {
    full_name: cleaned,
    surname: parts[0] || '',
    first_name: parts[1] || '',
    patronymic: parts.slice(2).join(' ')
  };
}

/**
 * Load and index the complete authorized student roster from Supabase (paginated past 1,000 rows).
 */
async function loadStudentsFromSupabase(supabase, tableName = 'ttpu_roster') {
  const byId = new Map();
  let from = 0;

  while (true) {
    const { data, error } = await supabase
      .from(tableName)
      .select('student_id, full_name, group_code, study_year, faculty')
      .order('student_id', { ascending: true })
      .range(from, from + PAGE_SIZE - 1);

    if (error) {
      throw new Error(`Failed to load students from Supabase (${tableName}): ${error.message}`);
    }
    if (!data || data.length === 0) break;

    for (const row of data) {
      const id = normalizeStudentId(row.student_id);
      if (!id) continue;
      const nameParts = splitRosterFullName(row.full_name);
      if (normalizeNameTokens(nameParts.full_name).length < 2) continue;

      byId.set(id, {
        student_id: id,
        full_name: nameParts.full_name,
        surname: nameParts.surname,
        first_name: nameParts.first_name,
        patronymic: nameParts.patronymic,
        group: row.group_code || '',
        faculty: row.faculty || '',
        year: row.study_year !== null && row.study_year !== undefined ? String(row.study_year) : '',
        source_file: `supabase:${tableName}`
      });
    }

    if (data.length < PAGE_SIZE) break;
    from += PAGE_SIZE;
  }

  return {
    generated_at: new Date().toISOString(),
    source_dir: `supabase:${tableName}`,
    total_files: 0,
    total_students: byId.size,
    students: Array.from(byId.values()),
    byId
  };
}

function rowToUserRecord(row) {
  if (!row) return null;
  return {
    id: Number(row.telegram_id),
    username: row.username ?? null,
    first_name: row.first_name ?? null,
    last_name: row.last_name ?? null,
    phone_number: row.phone_number ?? null,
    verified: Boolean(row.verified),
    student_id: row.student_id ?? null,
    verified_full_name: row.verified_full_name ?? null,
    student_group: row.student_group ?? null,
    student_faculty: row.student_faculty ?? null,
    verified_at: row.verified_at ?? null,
    date_joined: row.date_joined ?? null,
    questions_today: Number(row.questions_today || 0),
    last_quiz_date: row.last_quiz_date || '',
    total_solved: Number(row.total_solved || 0),
    total_correct: Number(row.total_correct || 0),
    is_allowed: Boolean(row.is_allowed)
  };
}

function userRecordToRow(record) {
  return {
    telegram_id: Number(record.id),
    username: record.username ?? null,
    first_name: record.first_name ?? null,
    last_name: record.last_name ?? null,
    phone_number: record.phone_number ?? null,
    verified: Boolean(record.verified),
    student_id: record.student_id ?? null,
    verified_full_name: record.verified_full_name ?? null,
    student_group: record.student_group ?? null,
    student_faculty: record.student_faculty ?? null,
    verified_at: record.verified_at ?? null,
    date_joined: record.date_joined,
    questions_today: Number(record.questions_today || 0),
    last_quiz_date: record.last_quiz_date,
    total_solved: Number(record.total_solved || 0),
    total_correct: Number(record.total_correct || 0),
    is_allowed: Boolean(record.is_allowed)
  };
}

/**
 * Create an async Supabase-backed storage manager (drop-in replacement for local storage.js).
 * Persists users in `roi_bot_users` and per-question logs in `roi_bot_progress`.
 */
function createSupabaseStorage({
  supabase,
  timeZone = DEFAULT_TIMEZONE,
  resetHour = DEFAULT_RESET_HOUR,
  usersTable = 'roi_bot_users',
  progressTable = 'roi_bot_progress'
}) {
  if (!supabase) {
    throw new Error('createSupabaseStorage requires a Supabase client.');
  }
  const safeResetHour = Math.max(0, Math.min(23, Number.parseInt(resetHour, 10) || 0));

  async function getUsers() {
    const out = [];
    let from = 0;

    while (true) {
      const { data, error } = await supabase
        .from(usersTable)
        .select('*')
        .order('date_joined', { ascending: true })
        .range(from, from + PAGE_SIZE - 1);

      if (error) {
        throw new Error(`Supabase getUsers failed: ${error.message}`);
      }
      if (!data || data.length === 0) break;
      out.push(...data.map(rowToUserRecord));
      if (data.length < PAGE_SIZE) break;
      from += PAGE_SIZE;
    }

    return out;
  }

  async function getUser(telegramId) {
    const { data, error } = await supabase
      .from(usersTable)
      .select('*')
      .eq('telegram_id', Number(telegramId))
      .maybeSingle();

    if (error) {
      throw new Error(`Supabase getUser failed: ${error.message}`);
    }
    return rowToUserRecord(data);
  }

  async function upsertUser(tgUser, extraFields = {}, now = new Date()) {
    const today = getDateInTimezone(now, timeZone, safeResetHour);
    const existing = await getUser(tgUser.id);

    const defaults = {
      id: Number(tgUser.id),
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

    const merged = {
      ...defaults,
      ...(existing || {}),
      ...profileUpdates,
      ...extraFields,
      id: Number(tgUser.id)
    };

    const { data, error } = await supabase
      .from(usersTable)
      .upsert(userRecordToRow(merged), { onConflict: 'telegram_id' })
      .select('*')
      .single();

    if (error) {
      throw new Error(`Supabase upsertUser failed: ${error.message}`);
    }
    return rowToUserRecord(data);
  }

  async function findUserByStudentId(studentId) {
    const norm = normalizeStudentId(studentId);
    if (!norm) return null;

    const { data, error } = await supabase
      .from(usersTable)
      .select('*')
      .eq('verified', true)
      .eq('student_id', norm)
      .maybeSingle();

    if (error) {
      throw new Error(`Supabase findUserByStudentId failed: ${error.message}`);
    }
    return rowToUserRecord(data);
  }

  async function unlinkStudentId(studentId) {
    const norm = normalizeStudentId(studentId);
    if (!norm) return null;

    const { data: existing, error: findErr } = await supabase
      .from(usersTable)
      .select('*')
      .eq('student_id', norm)
      .maybeSingle();

    if (findErr) {
      throw new Error(`Supabase unlinkStudentId lookup failed: ${findErr.message}`);
    }
    if (!existing) return null;

    const previous = rowToUserRecord(existing);
    const { error: updErr } = await supabase
      .from(usersTable)
      .update({
        verified: false,
        student_id: null,
        verified_full_name: null,
        student_group: null,
        student_faculty: null,
        verified_at: null
      })
      .eq('telegram_id', existing.telegram_id);

    if (updErr) {
      throw new Error(`Supabase unlinkStudentId update failed: ${updErr.message}`);
    }
    return previous;
  }

  async function syncDailyQuota(telegramId, now = new Date()) {
    const user = await getUser(telegramId);
    if (!user) return null;

    const today = getDateInTimezone(now, timeZone, safeResetHour);
    if (user.last_quiz_date !== today) {
      const { data, error } = await supabase
        .from(usersTable)
        .update({
          questions_today: 0,
          last_quiz_date: today
        })
        .eq('telegram_id', Number(telegramId))
        .select('*')
        .single();

      if (error) {
        throw new Error(`Supabase syncDailyQuota failed: ${error.message}`);
      }
      return rowToUserRecord(data);
    }
    return user;
  }

  async function recordAnswer(telegramId, isCorrect, now = new Date()) {
    const current = await getUser(telegramId);
    if (!current) return null;

    const today = getDateInTimezone(now, timeZone, safeResetHour);
    const questionsToday = current.last_quiz_date === today ? (current.questions_today || 0) : 0;

    const { data, error } = await supabase
      .from(usersTable)
      .update({
        last_quiz_date: today,
        questions_today: questionsToday + 1,
        total_solved: (current.total_solved || 0) + 1,
        total_correct: (current.total_correct || 0) + (isCorrect ? 1 : 0)
      })
      .eq('telegram_id', Number(telegramId))
      .select('*')
      .single();

    if (error) {
      throw new Error(`Supabase recordAnswer failed: ${error.message}`);
    }
    return rowToUserRecord(data);
  }

  async function logProgress(userId, questionId, isCorrect, now = new Date()) {
    const cleaned = String(userId).trim();
    if (!isValidNumericUserId(cleaned)) {
      throw new Error('Invalid user ID: must be strictly numeric');
    }

    const { error } = await supabase.from(progressTable).insert({
      telegram_id: Number(cleaned),
      question_id: String(questionId),
      is_correct: Boolean(isCorrect),
      answered_at: now.toISOString()
    });

    if (error) {
      throw new Error(`Supabase logProgress failed: ${error.message}`);
    }
    return true;
  }

  async function recordExamResults(telegramId, items, now = new Date(), opts = {}) {
    const safeItems = Array.isArray(items) ? items : [];
    const current = await getUser(telegramId);
    if (!current) return null;

    const today = getDateInTimezone(now, timeZone, safeResetHour);
    const examDayKey = opts.quotaDayKey || today;
    const correctDelta = safeItems.reduce((sum, item) => sum + (item.isCorrect ? 1 : 0), 0);

    const countsForCurrentDay = examDayKey === today;
    const existingTodayCount = current.last_quiz_date === today ? (current.questions_today || 0) : 0;
    const nextQuestionsToday = countsForCurrentDay
      ? existingTodayCount + safeItems.length
      : existingTodayCount;

    const { data, error } = await supabase
      .from(usersTable)
      .update({
        last_quiz_date: today,
        questions_today: nextQuestionsToday,
        total_solved: (current.total_solved || 0) + safeItems.length,
        total_correct: (current.total_correct || 0) + correctDelta
      })
      .eq('telegram_id', Number(telegramId))
      .select('*')
      .single();

    if (error) {
      throw new Error(`Supabase recordExamResults user update failed: ${error.message}`);
    }

    if (safeItems.length > 0) {
      const cleaned = String(telegramId).trim();
      if (!isValidNumericUserId(cleaned)) {
        throw new Error('Invalid user ID: must be strictly numeric');
      }
      const iso = now.toISOString();
      const rows = safeItems.map((item) => ({
        telegram_id: Number(cleaned),
        question_id: String(item.questionId),
        is_correct: Boolean(item.isCorrect),
        answered_at: iso
      }));
      const { error: logErr } = await supabase.from(progressTable).insert(rows);
      if (logErr) {
        throw new Error(`Supabase recordExamResults progress insert failed: ${logErr.message}`);
      }
    }

    return rowToUserRecord(data);
  }

  async function getProgressText(userId) {
    const cleaned = String(userId).trim();
    if (!isValidNumericUserId(cleaned)) {
      throw new Error('Invalid user ID: must be strictly numeric');
    }

    const rows = [];
    let from = 0;

    while (true) {
      const { data, error } = await supabase
        .from(progressTable)
        .select('question_id, is_correct, answered_at')
        .eq('telegram_id', Number(cleaned))
        .order('answered_at', { ascending: true })
        .range(from, from + PAGE_SIZE - 1);

      if (error) {
        throw new Error(`Supabase getProgressText failed: ${error.message}`);
      }
      if (!data || data.length === 0) break;
      rows.push(...data);
      if (data.length < PAGE_SIZE) break;
      from += PAGE_SIZE;
    }

    if (rows.length === 0) return null;
    return (
      rows
        .map(
          (r) =>
            `Question ID: ${r.question_id}, Time: ${r.answered_at}, Correct: ${Boolean(r.is_correct)}`
        )
        .join('\n') + '\n'
    );
  }

  async function getStats(now = new Date()) {
    const users = await getUsers();
    const today = getDateInTimezone(now, timeZone, safeResetHour);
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
    backend: 'supabase',
    timeZone,
    resetHour: safeResetHour,
    getUsers,
    getUser,
    upsertUser,
    findUserByStudentId,
    unlinkStudentId,
    syncDailyQuota,
    recordAnswer,
    recordExamResults,
    logProgress,
    getProgressText,
    getStats
  };
}

module.exports = {
  createSupabaseClient,
  loadQuestionsFromSupabase,
  loadStudentsFromSupabase,
  splitRosterFullName,
  createSupabaseStorage
};
