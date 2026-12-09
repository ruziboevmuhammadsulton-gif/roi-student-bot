'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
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
} = require('../src/verifier');
const {
  getDateInTimezone,
  isValidNumericUserId,
  createStorage
} = require('../src/storage');
const {
  shuffleFisherYates,
  buildAnswerCallbackData,
  parseAnswerCallbackData,
  createSessionManager
} = require('../src/quiz');
const {
  loadQuestionsFromSupabase,
  loadStudentsFromSupabase,
  createSupabaseStorage
} = require('../src/supabaseStore');
const { createBot, bootstrapBot, parseAdminUsernames } = require('../bot');
const { computeDetailedStats, buildStatsCsv } = require('../src/analytics');
const { verifyTelegramInitData } = require('../src/webapp');
const { createDailyQuestionDeck } = require('../src/dailyDeck');

// Build a deterministic 15-question synthetic pool so tests work cleanly in public CI
// without requiring any private question bank file on disk.
const TEST_QUESTION_POOL = Array.from({ length: 15 }, (_, idx) => ({
  id: `test_q_${String(idx + 1).padStart(2, '0')}`,
  text: `Sample chemistry question #${idx + 1}: Which option is correct?`,
  options: [
    { label: 'a', text: `Option A (${idx + 1})` },
    { label: 'b', text: `Option B (${idx + 1})` },
    { label: 'c', text: `Option C (${idx + 1})` },
    { label: 'd', text: `Option D (${idx + 1})` },
    { label: 'e', text: `Option E (${idx + 1})` }
  ],
  correctOffset: idx % 5
}));

// Purely fictional student fixtures covering all formats & edge cases (zero real PII)
const SYNTHETIC_STUDENTS = {
  generated_at: '2026-01-01T00:00:00Z',
  source_dir: 'mock',
  total_files: 2,
  total_students: 5,
  students: [
    {
      student_id: 'DEMO1001',
      full_name: 'QODIROVA XADICHA',
      surname: 'QODIROVA',
      first_name: 'XADICHA',
      patronymic: '',
      group: 'DEMO-23',
      faculty: 'Demo Engineering',
      year: '4',
      source_file: 'demo_a.pdf'
    },
    {
      student_id: 'DEMO1002',
      full_name: 'KARIMOV BEKHRUZ FARHODOVICH',
      surname: 'KARIMOV',
      first_name: 'BEKHRUZ',
      patronymic: 'FARHODOVICH',
      group: 'DEMO-26',
      faculty: 'Demo Engineering',
      year: '',
      source_file: 'demo_b.pdf'
    },
    {
      student_id: 'DEMO1003',
      full_name: "O'KTAMOV SARVAR BOTIR O'G'LI",
      surname: "O'KTAMOV",
      first_name: 'SARVAR',
      patronymic: "BOTIR O'G'LI",
      group: 'DEMO-26',
      faculty: 'Demo IT',
      year: '',
      source_file: 'demo_b.pdf'
    },
    {
      student_id: 'DEMO1004',
      full_name: 'AL MANSUR RIMA XISHAMOVNA',
      surname: 'AL MANSUR',
      first_name: 'RIMA',
      patronymic: 'XISHAMOVNA',
      group: 'DEMO-26',
      faculty: 'Demo Civil',
      year: '',
      source_file: 'demo_b.pdf'
    },
    {
      student_id: 'DEMO1005',
      full_name: 'ALIEVA (VALIEVA) DILAFRUZ',
      surname: 'ALIEVA (VALIEVA)',
      first_name: 'DILAFRUZ',
      patronymic: '',
      group: 'DEMO-24',
      faculty: 'Demo Business',
      year: '3',
      source_file: 'demo_a.pdf'
    }
  ]
};

// -------------------- MOCK TELEGRAF HARNESS --------------------

class MockTelegraf {
  constructor(token) {
    this.token = token;
    this.commands = new Map();
    this.actions = [];
    this.events = new Map();
    this.errorHandler = null;
    this.launched = false;
  }

  command(name, handler) {
    this.commands.set(name, handler);
  }

  action(trigger, handler) {
    this.actions.push({ trigger, handler });
  }

  on(eventName, handler) {
    this.events.set(eventName, handler);
  }

  catch(handler) {
    this.errorHandler = handler;
  }

  async launch(onLaunch) {
    this.launched = true;
    if (typeof onLaunch === 'function') onLaunch();
  }

  stop() {
    this.launched = false;
  }

  async dispatchCommand(name, ctx) {
    const handler = this.commands.get(name);
    if (!handler) throw new Error(`No handler registered for /${name}`);
    return handler(ctx);
  }

  async dispatchEvent(eventName, ctx) {
    const handler = this.events.get(eventName);
    if (!handler) throw new Error(`No handler registered for event ${eventName}`);
    return handler(ctx);
  }

  async dispatchAction(data, ctx) {
    for (const { trigger, handler } of this.actions) {
      if (typeof trigger === 'string' && trigger === data) {
        return handler(ctx);
      }
      if (trigger instanceof RegExp) {
        const match = data.match(trigger);
        if (match) {
          ctx.match = match;
          return handler(ctx);
        }
      }
    }
    throw new Error(`No action handler matched: ${data}`);
  }
}

function makeMockCtx({
  from,
  chat = { type: 'private' },
  text = '',
  contact = null,
  forward_from = null,
  forward_origin = null,
  forward_sender_name = null,
  callbackData = null,
  chatMemberStatus = 'member',
  chatMemberError = null
}) {
  const replies = [];
  const documents = [];
  const cbAnswers = [];
  let editedMarkupCount = 0;

  const ctx = {
    from,
    chat,
    message: {
      text,
      contact,
      forward_from,
      forward_origin,
      forward_sender_name
    },
    callbackQuery: callbackData ? { data: callbackData } : undefined,
    telegram: {
      async getChatMember() {
        if (chatMemberError) throw chatMemberError;
        return { status: chatMemberStatus };
      }
    },
    async reply(msg, extra) {
      replies.push({ text: msg, extra });
      return { message_id: replies.length };
    },
    async replyWithDocument(doc) {
      documents.push(doc);
      return { message_id: documents.length };
    },
    async answerCbQuery(msg, opts) {
      cbAnswers.push({ text: msg, opts });
    },
    async editMessageReplyMarkup(markup) {
      editedMarkupCount += 1;
      return markup;
    }
  };

  return {
    ctx,
    replies,
    documents,
    cbAnswers,
    getEditedMarkupCount: () => editedMarkupCount
  };
}

// -------------------- IN-MEMORY MOCK SUPABASE CLIENT --------------------

function createMockSupabase(initialTables = {}) {
  const tables = {
    roi_chem_questions: [...(initialTables.roi_chem_questions || [])],
    ttpu_roster: [...(initialTables.ttpu_roster || [])],
    roi_bot_users: [...(initialTables.roi_bot_users || [])],
    roi_bot_progress: [...(initialTables.roi_bot_progress || [])]
  };
  let progressSeq = 1;

  function makeQuery(tableName) {
    const state = {
      op: 'select',
      filters: [],
      orderBy: null,
      rangeSpec: null,
      payload: null,
      onConflict: null,
      expectSingle: null
    };

    const q = {
      select() {
        if (state.op !== 'upsert' && state.op !== 'update') state.op = 'select';
        return q;
      },
      insert(row) {
        state.op = 'insert';
        state.payload = row;
        return q;
      },
      upsert(row, opts = {}) {
        state.op = 'upsert';
        state.payload = row;
        state.onConflict = opts.onConflict || null;
        return q;
      },
      update(patch) {
        state.op = 'update';
        state.payload = patch;
        return q;
      },
      eq(col, val) {
        state.filters.push((r) => r[col] === val);
        return q;
      },
      order(col, opts = {}) {
        state.orderBy = { col, ascending: opts.ascending !== false };
        return q;
      },
      range(from, to) {
        state.rangeSpec = { from, to };
        return q;
      },
      single() {
        state.expectSingle = 'single';
        return execute();
      },
      maybeSingle() {
        state.expectSingle = 'maybeSingle';
        return execute();
      },
      then(resolve, reject) {
        return execute().then(resolve, reject);
      }
    };

    async function execute() {
      const rows = tables[tableName];
      if (!rows) return { data: null, error: { message: `Unknown table: ${tableName}` } };

      if (state.op === 'insert') {
        if (Array.isArray(state.payload)) {
          const inserted = state.payload.map((item) => {
            const rec = { id: progressSeq++, ...item };
            rows.push(rec);
            return rec;
          });
          return { data: inserted, error: null };
        }
        const rec = { id: progressSeq++, ...state.payload };
        rows.push(rec);
        return { data: rec, error: null };
      }

      if (state.op === 'upsert') {
        const keyCol = state.onConflict || 'telegram_id';
        const idx = rows.findIndex((r) => r[keyCol] === state.payload[keyCol]);
        const saved = { ...state.payload };
        if (idx >= 0) {
          rows[idx] = { ...rows[idx], ...saved };
        } else {
          rows.push(saved);
        }
        const out = idx >= 0 ? rows[idx] : saved;
        return { data: state.expectSingle ? { ...out } : [{ ...out }], error: null };
      }

      if (state.op === 'update') {
        const updated = [];
        for (let i = 0; i < rows.length; i += 1) {
          if (state.filters.every((fn) => fn(rows[i]))) {
            rows[i] = { ...rows[i], ...state.payload };
            updated.push({ ...rows[i] });
          }
        }
        if (state.expectSingle === 'single') {
          return updated.length > 0
            ? { data: updated[0], error: null }
            : { data: null, error: { message: 'Row not found' } };
        }
        return { data: updated, error: null };
      }

      // SELECT
      let result = rows.filter((r) => state.filters.every((fn) => fn(r))).map((r) => ({ ...r }));
      if (state.orderBy) {
        const { col, ascending } = state.orderBy;
        result.sort((a, b) => {
          const av = a[col] ?? '';
          const bv = b[col] ?? '';
          return ascending ? (av > bv ? 1 : av < bv ? -1 : 0) : av < bv ? 1 : av > bv ? -1 : 0;
        });
      }
      if (state.rangeSpec) {
        result = result.slice(state.rangeSpec.from, state.rangeSpec.to + 1);
      }

      if (state.expectSingle === 'maybeSingle') {
        return { data: result[0] || null, error: null };
      }
      if (state.expectSingle === 'single') {
        return result[0]
          ? { data: result[0], error: null }
          : { data: null, error: { message: 'No rows' } };
      }
      return { data: result, error: null };
    }

    return q;
  }

  return {
    tables,
    from(tableName) {
      return makeQuery(tableName);
    }
  };
}

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'student-bot-test-'));
}

// -------------------- 1. VERIFIER TESTS --------------------

test('verifier: normalizeStudentId handles whitespace and case', () => {
  assert.equal(normalizeStudentId('  demo1001  '), 'DEMO1001');
  assert.equal(normalizeStudentId('ad 12 345'), 'AD12345');
  assert.equal(normalizeStudentId('u12345'), 'U12345');
  assert.equal(normalizeStudentId(''), '');
  assert.equal(normalizeStudentId(null), '');
});

test('verifier: normalizeNameTokens unifies apostrophes, diacritics, hyphens, and Uzbek patronymics', () => {
  assert.deepEqual(
    normalizeNameTokens("O'ktamov Sarvar Botir O'g'li"),
    ['OKTAMOV', 'SARVAR', 'BOTIR', 'OGLI']
  );
  assert.deepEqual(
    normalizeNameTokens('OʻKTAMOV SARVAR BOTIR OG’LI'),
    ['OKTAMOV', 'SARVAR', 'BOTIR', 'OGLI']
  );
  assert.deepEqual(
    normalizeNameTokens('O`ktamov Sarvar Botir Ugʼli'),
    ['OKTAMOV', 'SARVAR', 'BOTIR', 'OGLI']
  );
  assert.deepEqual(normalizeNameTokens('Õktamov Ğulom'), ['OKTAMOV', 'GULOM']);
  assert.deepEqual(normalizeNameTokens('Al-Mansur, Rima'), ['AL', 'MANSUR', 'RIMA']);
});

test('verifier: verifyStudent passes valid variations and rejects spoofing/mismatches', () => {
  // Format A: normal and reversed order, lowercase ID
  assert.equal(verifyStudent(SYNTHETIC_STUDENTS, 'demo1001', 'Xadicha Qodirova').ok, true);
  assert.equal(verifyStudent(SYNTHETIC_STUDENTS, 'DEMO1001', 'QODIROVA XADICHA').ok, true);

  // Format B: with and without patronymic
  assert.equal(verifyStudent(SYNTHETIC_STUDENTS, 'demo1002', 'Karimov Bekhruz').ok, true);
  assert.equal(
    verifyStudent(SYNTHETIC_STUDENTS, 'DEMO1002', 'Karimov Bekhruz Farhodovich').ok,
    true
  );
  assert.equal(
    verifyStudent(SYNTHETIC_STUDENTS, 'DEMO1002', 'Bekhruz Farhodovich Karimov').ok,
    true
  );

  // Apostrophe / patronymic variants
  assert.equal(
    verifyStudent(SYNTHETIC_STUDENTS, 'demo1003', 'Oktamov Sarvar Botir Ugli').ok,
    true
  );
  assert.equal(verifyStudent(SYNTHETIC_STUDENTS, 'DEMO1003', 'Sarvar Oʻktamov').ok, true);

  // Multi-word surname
  assert.equal(verifyStudent(SYNTHETIC_STUDENTS, 'demo1004', 'Al Mansur Rima').ok, true);
  assert.equal(
    verifyStudent(SYNTHETIC_STUDENTS, 'DEMO1004', 'Rima Al-Mansur Xishamovna').ok,
    true
  );
  assert.equal(verifyStudent(SYNTHETIC_STUDENTS, 'DEMO1004', 'Al Rima').ok, false);

  // Parenthesized alternate surname
  assert.equal(verifyStudent(SYNTHETIC_STUDENTS, 'demo1005', 'Alieva Dilafruz').ok, true);
  assert.equal(verifyStudent(SYNTHETIC_STUDENTS, 'DEMO1005', 'Valieva Dilafruz').ok, true);
  assert.equal(verifyStudent(SYNTHETIC_STUDENTS, 'DEMO1005', 'Alieva Valieva').ok, false);

  // Reject single-word guesses
  const singleWord = verifyStudent(SYNTHETIC_STUDENTS, 'DEMO1002', 'KARIMOV');
  assert.equal(singleWord.ok, false);
  assert.equal(singleWord.reason, 'NAME_TOO_SHORT');

  // Reject duplicate-token spoofing
  const dupToken = verifyStudent(SYNTHETIC_STUDENTS, 'DEMO1002', 'KARIMOV KARIMOV');
  assert.equal(dupToken.ok, false);
  assert.equal(dupToken.reason, 'NAME_MISMATCH');

  // Reject surname + patronymic without given name
  assert.equal(verifyStudent(SYNTHETIC_STUDENTS, 'DEMO1002', 'KARIMOV FARHODOVICH').ok, false);

  // Reject wrong name or unknown ID
  assert.equal(verifyStudent(SYNTHETIC_STUDENTS, 'DEMO1002', 'Ali Valiyev').ok, false);
  const unknown = verifyStudent(SYNTHETIC_STUDENTS, 'DEMO9999', 'Karimov Bekhruz');
  assert.equal(unknown.ok, false);
  assert.equal(unknown.reason, 'ID_NOT_FOUND');
});

test('verifier: Cyrillic, Uzbek/Russian transliteration variants, small typos, compound names, and strict ID', () => {
  // 1. Cyrillic -> Latin transliteration
  assert.equal(verifyStudent(SYNTHETIC_STUDENTS, 'DEMO1001', 'Қодирова Хадича').ok, true);
  assert.equal(verifyStudent(SYNTHETIC_STUDENTS, 'DEMO1001', 'Хадича Кодирова').ok, true);
  assert.equal(
    verifyStudent(SYNTHETIC_STUDENTS, 'DEMO1002', 'Каримов Бехруз Фарходович').ok,
    true
  );
  assert.equal(
    verifyStudent(SYNTHETIC_STUDENTS, 'DEMO1003', 'Ўктамов Сарвар Ботир ўғли').ok,
    true
  );

  // 2. Uzbek / Russian Latin spelling & transliteration variants
  assert.equal(phoneticKey('XADICHA'), phoneticKey('KHADICHA'));
  assert.equal(phoneticKey('XADICHA'), phoneticKey('HADICHA'));
  assert.equal(phoneticKey('QODIROVA'), phoneticKey('KODIROVA'));
  assert.equal(phoneticKey('ABDULLAEV'), phoneticKey('ABDULLAYEV'));
  assert.equal(phoneticKey('DJALILOV'), phoneticKey('JALILOV'));
  assert.equal(phoneticKey('SHOKHRUKH'), phoneticKey('SHOHRUH'));
  assert.equal(phoneticKey('BAXTIYOR'), phoneticKey('BAKHTIYOR'));

  assert.equal(verifyStudent(SYNTHETIC_STUDENTS, 'DEMO1001', 'Khadicha Kodirova').ok, true);
  assert.equal(verifyStudent(SYNTHETIC_STUDENTS, 'DEMO1002', 'Karimov Behruz').ok, true);
  assert.equal(verifyStudent(SYNTHETIC_STUDENTS, 'DEMO1002', 'Karimov Bexruz').ok, true);

  // 3. Small typos (missing char, extra char, adjacent transposition)
  assert.equal(damerauLevenshtein('KARIMOV', 'KARMIOV'), 1);
  assert.equal(verifyStudent(SYNTHETIC_STUDENTS, 'DEMO1001', 'Qodrova Xadica').ok, true);
  assert.equal(verifyStudent(SYNTHETIC_STUDENTS, 'DEMO1002', 'Karmiov Behrz').ok, true);
  assert.equal(verifyStudent(SYNTHETIC_STUDENTS, 'DEMO1003', 'Oktmov Sarvr').ok, true);

  // 4. Joined / split compound names
  assert.equal(verifyStudent(SYNTHETIC_STUDENTS, 'DEMO1004', 'Almansur Rima').ok, true);
  assert.equal(verifyStudent(SYNTHETIC_STUDENTS, 'DEMO1002', 'Karimov Bek Hruz').ok, true);

  // 5. Format A record (no patronymic in roster) where student supplies patronymic
  assert.equal(
    verifyStudent(SYNTHETIC_STUDENTS, 'DEMO1001', 'Qodirova Xadicha Rustamovna').ok,
    true
  );
  assert.equal(
    verifyStudent(SYNTHETIC_STUDENTS, 'DEMO1001', 'Qodirova Xadicha Rustam qizi').ok,
    true
  );
  // Reject > 2 extra tokens or missing required first name
  assert.equal(
    verifyStudent(SYNTHETIC_STUDENTS, 'DEMO1001', 'Qodirova Xadicha One Two Three').ok,
    false
  );
  assert.equal(verifyStudent(SYNTHETIC_STUDENTS, 'DEMO1001', 'Qodirova Rustamovna').ok, false);

  // 6. Strict Student ID: even a 1-digit mistake MUST fail
  const wrongId = verifyStudent(SYNTHETIC_STUDENTS, 'DEMO1009', 'Qodirova Xadicha');
  assert.equal(wrongId.ok, false);
  assert.equal(wrongId.reason, 'ID_NOT_FOUND');

  // Another student's ID with mismatched name MUST fail
  assert.equal(verifyStudent(SYNTHETIC_STUDENTS, 'DEMO1002', 'Qodirova Xadicha').ok, false);

  // Similar-length but distinct names MUST fail (Sarvar vs Sardor)
  assert.equal(tokenMatchCost('SARVAR', 'SARDOR'), Infinity);
  assert.equal(verifyStudent(SYNTHETIC_STUDENTS, 'DEMO1003', 'Oktamov Sardor').ok, false);
});

test('verifier: optional local dataset smoke check (runs when private data/students.json exists)', () => {
  if (!fs.existsSync(DEFAULT_STUDENTS_FILE)) {
    // Public repo mode: verify students.example.json loads cleanly instead
    const samplePath = path.join(__dirname, '..', 'data', 'students.example.json');
    const sample = loadStudents(samplePath);
    assert.equal(sample.total_students, 2);
    assert.equal(verifyStudent(sample, 'demo10002', 'Jasur Aliyev').ok, true);
    return;
  }

  const realData = loadStudents(DEFAULT_STUDENTS_FILE);
  assert.ok(realData.total_students >= 2000, 'Local dataset should contain extracted roster');

  for (const s of realData.students) {
    assert.equal(verifyStudent(realData, s.student_id.toLowerCase(), s.full_name).ok, true);
    assert.equal(verifyStudent(realData, s.student_id, 'Nonexistent FakeStudent').ok, false);
  }

  // Cross-student spoofing check (0 false accepts across 300 distinct pairs)
  let falseAccepts = 0;
  for (let i = 0; i < 300; i += 1) {
    const a = realData.students[i];
    const b = realData.students[(i + 500) % realData.students.length];
    if (normalizeNameTokens(a.full_name).join(' ') === normalizeNameTokens(b.full_name).join(' ')) {
      continue;
    }
    if (verifyStudent(realData, a.student_id, b.full_name).ok) {
      falseAccepts += 1;
    }
  }
  assert.equal(falseAccepts, 0);
});

// -------------------- 2. LOCAL STORAGE TESTS --------------------

test('storage: atomic persistence, 13:00 Asia/Tashkent daily reset, 1-ID lock, and path traversal guard', () => {
  const tmpDir = makeTempDir();
  try {
    const usersFile = path.join(tmpDir, 'users.json');
    const progressDir = path.join(tmpDir, 'progress');
    const storage = createStorage({ usersFile, progressDir, timeZone: 'Asia/Tashkent', resetHour: 13 });

    // 12:59:59 Tashkent (07:59:59Z) -> still previous exam day (2026-05-01)
    // 13:00:00 Tashkent (08:00:00Z) -> new exam day (2026-05-02)
    const beforeReset = new Date('2026-05-02T07:59:59Z');
    const afterReset = new Date('2026-05-02T08:00:00Z');
    assert.equal(getDateInTimezone(beforeReset, 'Asia/Tashkent', 13), '2026-05-01');
    assert.equal(getDateInTimezone(afterReset, 'Asia/Tashkent', 13), '2026-05-02');

    storage.upsertUser(
      { id: 1001, username: 'alice', first_name: 'Alice', last_name: null },
      { verified: true, student_id: 'DEMO1002', verified_full_name: 'KARIMOV BEKHRUZ' },
      beforeReset
    );

    const filesInTmp = fs.readdirSync(tmpDir);
    assert.equal(filesInTmp.some((f) => f.endsWith('.tmp')), false);
    assert.equal(fs.existsSync(usersFile), true);

    storage.recordAnswer(1001, true, beforeReset);
    storage.recordAnswer(1001, false, beforeReset);
    let u = storage.getUser(1001);
    assert.equal(u.questions_today, 2);
    assert.equal(u.total_solved, 2);
    assert.equal(u.total_correct, 1);

    u = storage.syncDailyQuota(1001, afterReset);
    assert.equal(u.questions_today, 0);
    assert.equal(u.last_quiz_date, '2026-05-02');

    assert.equal(storage.findUserByStudentId('demo1002').id, 1001);
    const unlinked = storage.unlinkStudentId('DEMO1002');
    assert.equal(unlinked.id, 1001);
    assert.equal(storage.findUserByStudentId('DEMO1002'), null);

    assert.equal(isValidNumericUserId('123456789'), true);
    assert.equal(isValidNumericUserId('../users'), false);
    assert.throws(() => storage.getProgressFilePath('../users'), /Invalid user ID/);

    storage.logProgress(1001, 'test_q_01', true, beforeReset);
    const logContent = storage.getProgressText(1001);
    assert.match(logContent, /Question ID: test_q_01/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// -------------------- 3. QUIZ ENGINE TESTS --------------------

test('quiz: Fisher-Yates shuffle, scoped callbacks, stale-button rejection, and quota cap', () => {
  const input = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const shuffled = shuffleFisherYates(input);
  assert.deepEqual([...shuffled].sort((a, b) => a - b), input);

  const cb = buildAnswerCallbackData('abcd1234', 2, 3);
  assert.equal(cb, 'ans_abcd1234_2_3');
  assert.deepEqual(parseAnswerCallbackData(cb), {
    sessionId: 'abcd1234',
    qIndex: 2,
    optIndex: 3
  });
  assert.equal(parseAnswerCallbackData('ans_1'), null);

  let seq = 0;
  const manager = createSessionManager({
    questionPool: TEST_QUESTION_POOL,
    dailyLimit: 10,
    idGenerator: () => `sess${++seq}`
  });

  const s1 = manager.startSession(42, 3);
  assert.equal(s1.questions.length, 3);
  assert.equal(new Set(s1.questions.map((q) => q.id)).size, 3);

  const q0 = s1.questions[0];
  assert.equal(
    manager.submitAnswer(42, { sessionId: 'sess1', qIndex: 0, optIndex: q0.correctOffset }).ok,
    true
  );
  assert.equal(
    manager.submitAnswer(42, { sessionId: 'sess1', qIndex: 0, optIndex: q0.correctOffset }).reason,
    'STALE_QUESTION'
  );
  assert.equal(
    manager.submitAnswer(42, { sessionId: 'old999', qIndex: 1, optIndex: 0 }).reason,
    'STALE_SESSION'
  );
  assert.equal(
    manager.submitAnswer(42, { sessionId: 'sess1', qIndex: 1, optIndex: 99 }).reason,
    'INVALID_OPTION'
  );
});

// -------------------- 4. SUPABASE STORE & BOOTSTRAP TESTS --------------------

test('supabaseStore: paginated loading (>1000 students), locked questions, async storage, and bootstrapBot', async () => {
  // Build 1,250 roster rows to exercise 2-page Supabase pagination (> 1000)
  const mockRoster = [];
  for (let i = 1; i <= 1250; i += 1) {
    mockRoster.push({
      student_id: `SB${String(i).padStart(5, '0')}`,
      full_name: i === 1 ? 'KARIMOV BEKHRUZ FARHODOVICH' : `STUDENT${i} GIVEN${i}`,
      group_code: 'SB-26',
      study_year: 1,
      faculty: 'Engineering'
    });
  }

  const mockQuestions = TEST_QUESTION_POOL.map((q) => ({
    id: q.id,
    question_text: q.text,
    options: q.options,
    correct_offset: q.correctOffset
  }));

  const mockSupabase = createMockSupabase({
    roi_chem_questions: mockQuestions,
    ttpu_roster: mockRoster
  });

  // 1. Paginated loaders
  const loadedQuestions = await loadQuestionsFromSupabase(mockSupabase);
  assert.equal(loadedQuestions.length, 15);
  assert.equal(loadedQuestions[0].id, 'test_q_01');
  assert.equal(loadedQuestions[0].correctOffset, 0);

  const loadedStudents = await loadStudentsFromSupabase(mockSupabase);
  assert.equal(loadedStudents.total_students, 1250);
  assert.equal(verifyStudent(loadedStudents, 'sb00001', 'Behruz Karimov').ok, true);

  // 2. Fail-fast when SUPABASE_URL is set without SUPABASE_SECRET_KEY
  await assert.rejects(
    () =>
      bootstrapBot({
        token: 'TEST_TOKEN',
        supabaseUrl: 'https://example.supabase.co',
        supabaseSecretKey: ''
      }),
    /SUPABASE_SECRET_KEY/
  );

  // 3. Full bootstrapBot with mocked Supabase client
  let currentTime = new Date('2026-05-01T10:00:00Z'); // 15:00 Tashkent -> exam day 2026-05-01
  const app = await bootstrapBot({
    token: 'TEST_TOKEN_SUPABASE',
    TelegrafClass: MockTelegraf,
    supabaseClient: mockSupabase,
    authorizedUser: 'admin_user',
    webAppUrl: 'https://exam.example.test',
    now: () => currentTime
  });

  assert.equal(app.storage.backend, 'supabase');
  assert.equal(app.studentsData.total_students, 1250);
  assert.equal(app.questionPool.length, 15);

  const tgUser = { id: 7771, username: 'demo_student', first_name: 'Bekhruz' };
  const admin = { id: 9991, username: 'admin_user', first_name: 'Admin' };

  // Complete 3-step verification via Supabase-backed storage
  let m = makeMockCtx({ from: tgUser, contact: { user_id: 7771, phone_number: '+998901234567' } });
  await app.bot.dispatchEvent('contact', m.ctx);
  m = makeMockCtx({ from: tgUser, text: 'sb00001' });
  await app.bot.dispatchEvent('text', m.ctx);
  m = makeMockCtx({ from: tgUser, text: 'Каримов Бехруз' });
  await app.bot.dispatchEvent('text', m.ctx);
  assert.match(m.replies[0].text, /Verification successful/i);

  const savedUser = await app.storage.getUser(7771);
  assert.equal(savedUser.verified, true);
  assert.equal(savedUser.student_id, 'SB00001');

  // /quiz launches the Exam App & recordExamResults stores user totals + progress in Supabase
  m = makeMockCtx({ from: tgUser, text: '/quiz', chatMemberStatus: 'member' });
  await app.bot.dispatchCommand('quiz', m.ctx);
  assert.equal(m.replies[0].extra.reply_markup.inline_keyboard[0][0].web_app.url, 'https://exam.example.test');

  await app.storage.recordExamResults(
    7771,
    [{ questionId: 'test_q_01', isCorrect: true }],
    currentTime
  );
  assert.equal((await app.storage.getUser(7771)).questions_today, 1);

  // Admin /get_progress & /users export directly from Supabase
  m = makeMockCtx({ from: admin, text: '/get_progress 7771' });
  await app.bot.dispatchCommand('get_progress', m.ctx);
  assert.equal(m.documents.length, 1);
  assert.match(m.documents[0].source.toString('utf8'), /Question ID: test_q_/);

  m = makeMockCtx({ from: admin, text: '/users' });
  await app.bot.dispatchCommand('users', m.ctx);
  assert.equal(m.documents.length, 1);
  assert.match(m.documents[0].source.toString('utf8'), /SB00001/);

  // Before 13:00 Tashkent on May 2 (07:55Z = 12:55 Tashkent) -> still same exam day 2026-05-01
  currentTime = new Date('2026-05-02T07:55:00Z');
  let rolled = await app.storage.syncDailyQuota(7771, currentTime);
  assert.equal(rolled.questions_today, 1);
  assert.equal(rolled.last_quiz_date, '2026-05-01');

  // At 13:05 Tashkent on May 2 (08:05Z) -> daily quota resets for exam day 2026-05-02
  currentTime = new Date('2026-05-02T08:05:00Z');
  rolled = await app.storage.syncDailyQuota(7771, currentTime);
  assert.equal(rolled.questions_today, 0);
  assert.equal(rolled.last_quiz_date, '2026-05-02');
});

// -------------------- 5. END-TO-END BOT FLOW TESTS (LOCAL MOCKED TELEGRAF) --------------------

test('bot.js: full verification, 1-ID lock, channel check, 10/day cap, Tashkent reset, and admin commands', async () => {
  const tmpDir = makeTempDir();
  try {
    let currentTime = new Date('2026-05-01T10:00:00Z');
    let sidSeq = 0;

    const app = createBot({
      token: 'TEST_TOKEN_NOT_REAL',
      TelegrafClass: MockTelegraf,
      studentsData: SYNTHETIC_STUDENTS,
      questionPool: TEST_QUESTION_POOL,
      usersFile: path.join(tmpDir, 'users.json'),
      progressDir: path.join(tmpDir, 'progress'),
      dailyLimit: 10,
      resetTimezone: 'Asia/Tashkent',
      resetHour: 13,
      webAppUrl: 'https://exam.example.test',
      authorizedUser: 'creador_de_ley',
      now: () => currentTime,
      idGenerator: () => `run${++sidSeq}`
    });

    const { bot, storage, examManager } = app;
    assert.equal(bot.launched, false);

    const studentA = { id: 5001, username: 'student_a', first_name: 'Bekhruz' };
    const studentB = { id: 5002, username: 'student_b', first_name: 'OtherUser' };
    const adminUser = { id: 9001, username: 'creador_de_ley', first_name: 'Admin' };

    let mock = makeMockCtx({ from: studentA, text: '/start' });
    await bot.dispatchCommand('start', mock.ctx);
    assert.match(mock.replies[0].text, /Step 1\/3/);

    mock = makeMockCtx({
      from: studentA,
      contact: { user_id: 9999, phone_number: '+998901112233' }
    });
    await bot.dispatchEvent('contact', mock.ctx);
    assert.match(mock.replies[0].text, /share your own phone number/i);

    mock = makeMockCtx({
      from: studentA,
      contact: { user_id: 5001, phone_number: '+998901112233' }
    });
    await bot.dispatchEvent('contact', mock.ctx);
    assert.match(mock.replies[0].text, /Step 2\/3/);

    mock = makeMockCtx({ from: studentA, text: '/something' });
    await bot.dispatchEvent('text', mock.ctx);
    assert.equal(mock.replies.length, 0);

    mock = makeMockCtx({ from: studentA, text: '/cancel' });
    await bot.dispatchCommand('cancel', mock.ctx);
    assert.match(mock.replies[0].text, /cancelled/i);

    mock = makeMockCtx({ from: studentA, text: '/verify' });
    await bot.dispatchCommand('verify', mock.ctx);
    assert.match(mock.replies[0].text, /Step 2\/3/);

    mock = makeMockCtx({ from: studentA, text: 'demo1002' });
    await bot.dispatchEvent('text', mock.ctx);
    mock = makeMockCtx({ from: studentA, text: 'Wrong Person' });
    await bot.dispatchEvent('text', mock.ctx);
    assert.match(mock.replies[0].text, /Verification failed/i);
    assert.doesNotMatch(mock.replies[0].text, /KARIMOV|BEKHRUZ/i);

    // Retry with Cyrillic & reversed order
    mock = makeMockCtx({ from: studentA, text: '/verify' });
    await bot.dispatchCommand('verify', mock.ctx);
    mock = makeMockCtx({ from: studentA, text: '  demo1002 ' });
    await bot.dispatchEvent('text', mock.ctx);
    mock = makeMockCtx({ from: studentA, text: 'Бехруз Каримов' });
    await bot.dispatchEvent('text', mock.ctx);
    assert.match(mock.replies[0].text, /Verification successful/i);
    assert.equal(storage.getUser(5001).verified, true);
    assert.equal(storage.getUser(5001).student_id, 'DEMO1002');

    // Second Telegram account cannot claim DEMO1002
    mock = makeMockCtx({
      from: studentB,
      contact: { user_id: 5002, phone_number: '+998902223344' }
    });
    await bot.dispatchEvent('contact', mock.ctx);
    mock = makeMockCtx({ from: studentB, text: 'DEMO1002' });
    await bot.dispatchEvent('text', mock.ctx);
    mock = makeMockCtx({ from: studentB, text: 'Karimov Bekhruz' });
    await bot.dispatchEvent('text', mock.ctx);
    assert.match(mock.replies[0].text, /already linked to another Telegram account/i);

    // Channel gate
    mock = makeMockCtx({ from: studentA, text: '/quiz', chatMemberStatus: 'left' });
    await bot.dispatchCommand('quiz', mock.ctx);
    assert.match(mock.replies[0].text, /must join our channel/i);

    // App-only /quiz button & 10/day cap via Mini App exam submission
    mock = makeMockCtx({ from: studentA, text: '/quiz', chatMemberStatus: 'member' });
    await bot.dispatchCommand('quiz', mock.ctx);
    assert.equal(mock.replies[0].extra.protect_content, true);
    assert.equal(
      mock.replies[0].extra.reply_markup.inline_keyboard[0][0].web_app.url,
      'https://exam.example.test'
    );

    const { exam } = examManager.startExam(5001, 10, currentTime);
    const allRight = Object.fromEntries(exam.questions.map((q, idx) => [idx, q.correctOffset]));
    const fin = examManager.finalizeExam(5001, exam.examId, allRight, 'manual', currentTime);
    storage.recordExamResults(5001, fin.progressItems, currentTime, { quotaDayKey: fin.result.examDayKey });
    assert.equal(storage.getUser(5001).questions_today, 10);

    mock = makeMockCtx({ from: studentA, text: '/quiz', chatMemberStatus: 'member' });
    await bot.dispatchCommand('quiz', mock.ctx);
    assert.match(mock.replies[0].text, /Daily limit reached \(10\/10\)/);
    assert.match(mock.replies[0].text, /13:00/);

    // Admin unlink frees DEMO1002
    mock = makeMockCtx({ from: adminUser, text: '/unlink demo1002' });
    await bot.dispatchCommand('unlink', mock.ctx);
    assert.match(mock.replies[0].text, /Unlinked Student ID DEMO1002/);
    assert.equal(storage.getUser(5001).verified, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// -------------------- 6. ADMIN ANALYTICS & CONFIDENTIALITY TESTS --------------------

test('analytics & admin confidentiality: averages, @RM_money_minded access, non-admin block, and group DM guard', async () => {
  assert.deepEqual(parseAdminUsernames(' @RM_money_minded , AnotherAdmin '), [
    'rm_money_minded',
    'anotheradmin'
  ]);

  const tmpDir = makeTempDir();
  try {
    const nowTime = new Date('2026-05-02T10:00:00Z'); // 2026-05-02 in Asia/Tashkent
    const app = createBot({
      token: 'TEST_TOKEN_ANALYTICS',
      TelegrafClass: MockTelegraf,
      studentsData: SYNTHETIC_STUDENTS,
      questionPool: TEST_QUESTION_POOL,
      usersFile: path.join(tmpDir, 'users.json'),
      progressDir: path.join(tmpDir, 'progress'),
      dailyLimit: 10,
      resetTimezone: 'Asia/Tashkent',
      authorizedUser: '@RM_money_minded',
      now: () => nowTime
    });

    const { bot, storage } = app;
    const adminUser = { id: 8001, username: 'RM_money_minded', first_name: 'Admin' };
    const regularStudent = { id: 6001, username: 'alice_chem', first_name: 'Alice' };

    // Seed 3 users: 2 active verified students (80% & 50%) + 1 unverified user (0 solved)
    storage.upsertUser(
      regularStudent,
      {
        verified: true,
        student_id: 'DEMO1001',
        verified_full_name: 'QODIROVA XADICHA',
        student_group: 'DEMO-23',
        student_faculty: 'Demo Engineering',
        phone_number: '+998901110001',
        last_quiz_date: '2026-05-02',
        questions_today: 5,
        total_solved: 10,
        total_correct: 8
      },
      nowTime
    );
    storage.upsertUser(
      { id: 6002, username: 'bob_chem', first_name: 'Bob' },
      {
        verified: true,
        student_id: 'DEMO1002',
        verified_full_name: 'KARIMOV BEKHRUZ',
        student_group: 'DEMO-26',
        student_faculty: 'Demo Engineering',
        last_quiz_date: '2026-05-01',
        questions_today: 4, // yesterday -> should count as 0 today
        total_solved: 6,
        total_correct: 3
      },
      nowTime
    );
    storage.upsertUser(
      { id: 6003, username: 'newcomer', first_name: 'New' },
      { verified: false, total_solved: 0, total_correct: 0 },
      nowTime
    );
    storage.logProgress(6001, 'test_q_01', true, nowTime);
    storage.logProgress(6001, 'test_q_02', false, nowTime);

    // Direct analytics math verification:
    // Total solved = 16, correct = 11 -> overall 68.75% (68.8%)
    // Active quiz takers = 2 -> avg solved = 8.0, avg correct = 5.5
    // Mean & median student accuracy = (80 + 50)/2 = 65.0%
    const computed = computeDetailedStats(storage.getUsers(), {
      now: nowTime,
      timeZone: 'Asia/Tashkent',
      rosterTotal: 5
    });
    assert.equal(computed.totalUsers, 3);
    assert.equal(computed.verifiedUsers, 2);
    assert.equal(computed.activeToday, 1);
    assert.equal(computed.questionsAnsweredToday, 5);
    assert.equal(computed.totalSolved, 16);
    assert.equal(computed.totalCorrect, 11);
    assert.equal(computed.avgSolvedPerActive, 8);
    assert.equal(computed.avgCorrectPerActive, 5.5);
    assert.equal(computed.meanStudentAccuracy, 65);
    assert.equal(computed.medianStudentAccuracy, 65);

    // 1. Non-admin gets ZERO output across ALL confidential admin commands
    for (const cmd of [
      'admin',
      'stats',
      'students',
      'leaderboard',
      'today',
      'student',
      'info',
      'find',
      'whois',
      'group',
      'export_stats',
      'users'
    ]) {
      const m = makeMockCtx({ from: regularStudent, text: `/${cmd} DEMO1001` });
      await bot.dispatchCommand(cmd, m.ctx);
      assert.equal(m.replies.length, 0, `Non-admin should be silently ignored on /${cmd}`);
      assert.equal(m.documents.length, 0, `Non-admin should receive no files on /${cmd}`);
    }

    // 2. Admin running confidential command inside a group chat is blocked to protect privacy
    let m = makeMockCtx({ from: adminUser, chat: { type: 'group' }, text: '/stats' });
    await bot.dispatchCommand('stats', m.ctx);
    assert.match(m.replies[0].text, /only available in private chat/i);
    assert.doesNotMatch(m.replies[0].text, /QODIROVA/i);

    // 3. Admin in private DM gets full /admin menu, /stats averages, /students, /today, /student, /export_stats
    m = makeMockCtx({ from: adminUser, text: '/admin' });
    await bot.dispatchCommand('admin', m.ctx);
    assert.match(m.replies[0].text, /Confidential Admin Console/);

    m = makeMockCtx({ from: adminUser, text: '/stats' });
    await bot.dispatchCommand('stats', m.ctx);
    assert.match(m.replies[0].text, /Overall Accuracy: 68\.8%/);
    assert.match(m.replies[0].text, /Avg Solved \/ Active Student: 8/);
    assert.match(m.replies[0].text, /Avg Correct \/ Active Student: 5\.5/);
    assert.match(m.replies[0].text, /Mean Student Accuracy: 65\.0%/);
    assert.match(m.replies[0].text, /QODIROVA XADICHA/);

    m = makeMockCtx({ from: adminUser, text: '/students' });
    await bot.dispatchCommand('students', m.ctx);
    assert.match(m.replies[0].text, /1\. ✅ QODIROVA XADICHA \[DEMO1001\]/);
    assert.match(m.replies[0].text, /8\/10 \(80\.0%\)/);
    assert.match(m.replies[0].text, /2\. ✅ KARIMOV BEKHRUZ \[DEMO1002\]/);

    m = makeMockCtx({ from: adminUser, text: '/today' });
    await bot.dispatchCommand('today', m.ctx);
    assert.match(m.replies[0].text, /Active: 1/);
    assert.match(m.replies[0].text, /QODIROVA XADICHA/);
    assert.doesNotMatch(m.replies[0].text, /KARIMOV BEKHRUZ/);

    m = makeMockCtx({ from: adminUser, text: '/student DEMO1001' });
    await bot.dispatchCommand('student', m.ctx);
    assert.match(m.replies[0].text, /QODIROVA XADICHA/);
    assert.match(m.replies[0].text, /Correct: 8 \| Wrong: 2/);
    assert.match(m.replies[0].text, /Last 2 Answers \(1\/2\): ✅❌/);

    // /info by phone number, last 4 digits, @username, and Cyrillic surname
    m = makeMockCtx({ from: adminUser, text: '/info +998901110001' });
    await bot.dispatchCommand('info', m.ctx);
    assert.match(m.replies[0].text, /QODIROVA XADICHA/);
    assert.match(m.replies[0].text, /\+998901110001/);

    m = makeMockCtx({ from: adminUser, text: '/find 0001' });
    await bot.dispatchCommand('find', m.ctx);
    assert.match(m.replies[0].text, /QODIROVA XADICHA/);

    m = makeMockCtx({ from: adminUser, text: '/whois @bob_chem' });
    await bot.dispatchCommand('whois', m.ctx);
    assert.match(m.replies[0].text, /KARIMOV BEKHRUZ/);
    assert.match(m.replies[0].text, /Correct: 3 \| Wrong: 3/);

    m = makeMockCtx({ from: adminUser, text: '/info Қодирова' });
    await bot.dispatchCommand('info', m.ctx);
    assert.match(m.replies[0].text, /QODIROVA XADICHA/);

    // /info on a roster student who has NOT started/verified the bot yet
    m = makeMockCtx({ from: adminUser, text: '/info DEMO1003' });
    await bot.dispatchCommand('info', m.ctx);
    assert.match(m.replies[0].text, /O'KTAMOV SARVAR/);
    assert.match(m.replies[0].text, /Has not verified\/used the bot yet/i);

    // /group report
    m = makeMockCtx({ from: adminUser, text: '/group DEMO-23' });
    await bot.dispatchCommand('group', m.ctx);
    assert.match(m.replies[0].text, /Students in Roster: 1/);
    assert.match(m.replies[0].text, /Verified in Bot: 1 \(100\.0%\)/);
    assert.match(m.replies[0].text, /QODIROVA XADICHA/);

    // Admin forwarding a user's message returns that user's confidential report; non-admin gets nothing
    m = makeMockCtx({
      from: adminUser,
      text: 'forwarded text',
      forward_from: regularStudent
    });
    await bot.dispatchEvent('text', m.ctx);
    assert.match(m.replies[0].text, /QODIROVA XADICHA/);
    assert.match(m.replies[0].text, /Correct: 8 \| Wrong: 2/);

    m = makeMockCtx({
      from: regularStudent,
      text: 'forwarded text',
      forward_from: { id: 6002, username: 'bob_chem', first_name: 'Bob' }
    });
    await bot.dispatchEvent('text', m.ctx);
    assert.equal(m.replies.length, 0);

    m = makeMockCtx({ from: adminUser, text: '/export_stats' });
    await bot.dispatchCommand('export_stats', m.ctx);
    assert.equal(m.documents.length, 1);
    assert.equal(m.documents[0].filename, 'chemistry_bot_stats_2026-05-02.csv');
    const csvText = m.documents[0].source.toString('utf8');
    assert.match(csvText, /student_id,full_name,group/);
    assert.match(csvText, /DEMO1001,QODIROVA XADICHA,DEMO-23/);
    assert.match(csvText, /SUMMARY/);
    assert.equal(buildStatsCsv(computed), csvText);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// -------------------- 7. STRICT +998 UZBEKISTAN PHONE NUMBER TESTS --------------------

test('phone verification: enforces own real Uzbekistan +998 numbers only and blocks foreign numbers', async () => {
  // Unit checks for normalizer/validator
  assert.equal(normalizeUzbekPhoneNumber('+998901234567'), '+998901234567');
  assert.equal(normalizeUzbekPhoneNumber('998901234567'), '+998901234567');
  assert.equal(normalizeUzbekPhoneNumber('+998 90 123-45-67'), '+998901234567');
  assert.equal(normalizeUzbekPhoneNumber('998 (33) 555-66-77'), '+998335556677');
  assert.equal(isValidUzbekPhoneNumber('+998901234567'), true);

  for (const invalid of [
    '+12025550123',
    '12025550123',
    '+79161234567',
    '+447911123456',
    '+996555123456',
    '+992901234567',
    '+79981234567',
    '+99812345',
    '+99890123456789',
    '00998901234567',
    '',
    null
  ]) {
    assert.equal(normalizeUzbekPhoneNumber(invalid), null, `Should reject ${invalid}`);
    assert.equal(isValidUzbekPhoneNumber(invalid), false, `Should reject ${invalid}`);
  }

  const tmpDir = makeTempDir();
  try {
    const nowTime = new Date('2026-05-03T10:00:00Z');
    const app = createBot({
      token: 'TEST_TOKEN_PHONE',
      TelegrafClass: MockTelegraf,
      studentsData: SYNTHETIC_STUDENTS,
      questionPool: TEST_QUESTION_POOL,
      usersFile: path.join(tmpDir, 'users.json'),
      progressDir: path.join(tmpDir, 'progress'),
      dailyLimit: 10,
      resetTimezone: 'Asia/Tashkent',
      webAppUrl: 'https://exam.example.test',
      authorizedUser: 'RM_money_minded',
      now: () => nowTime
    });

    const { bot, storage } = app;
    const student = { id: 7101, username: 'uz_student', first_name: 'Sarvar' };

    // 1. Start verification -> Step 1 asks for +998 only
    let m = makeMockCtx({ from: student, text: '/start' });
    await bot.dispatchCommand('start', m.ctx);
    assert.match(m.replies[0].text, /\+998/);

    // 2. Typing "+998901234567" as text must NOT bypass native contact share
    m = makeMockCtx({ from: student, text: '+998901234567' });
    await bot.dispatchEvent('text', m.ctx);
    assert.match(m.replies[0].text, /Share Phone Number/i);
    assert.equal(storage.getUser(7101).phone_number, null);

    // 3. Sharing own US (+1) or Russian (+7) Telegram contact is rejected & NOT saved
    for (const foreign of ['+12025550123', '79161234567', '+447911123456']) {
      m = makeMockCtx({ from: student, contact: { user_id: 7101, phone_number: foreign } });
      await bot.dispatchEvent('contact', m.ctx);
      assert.match(m.replies[0].text, /Only real Uzbekistan phone numbers starting with \+998/i);
      assert.equal(storage.getUser(7101).phone_number, null);
    }

    // 4. Forwarding someone else's +998 contact is rejected
    m = makeMockCtx({ from: student, contact: { user_id: 9999, phone_number: '+998901234567' } });
    await bot.dispatchEvent('contact', m.ctx);
    assert.match(m.replies[0].text, /share your own phone number/i);
    assert.equal(storage.getUser(7101).phone_number, null);

    // 5. Sharing own Telegram +998 contact (even without leading "+") succeeds & stores canonical "+998..."
    m = makeMockCtx({ from: student, contact: { user_id: 7101, phone_number: '998901234567' } });
    await bot.dispatchEvent('contact', m.ctx);
    assert.match(m.replies[0].text, /Step 2\/3/);
    assert.equal(storage.getUser(7101).phone_number, '+998901234567');

    // 6. Existing verified user with a foreign phone number is blocked from /quiz until confirming +998
    const legacyForeign = { id: 7102, username: 'legacy_foreign', first_name: 'Legacy' };
    storage.upsertUser(
      legacyForeign,
      {
        verified: true,
        student_id: 'DEMO1001',
        verified_full_name: 'QODIROVA XADICHA',
        phone_number: '+12025550123'
      },
      nowTime
    );
    m = makeMockCtx({ from: legacyForeign, text: '/quiz', chatMemberStatus: 'member' });
    await bot.dispatchCommand('quiz', m.ctx);
    assert.match(m.replies[0].text, /Only real Uzbekistan phone numbers starting with \+998/i);

    // Once legacy user shares real +998 contact, they are unblocked
    m = makeMockCtx({ from: legacyForeign, contact: { user_id: 7102, phone_number: '+998911234567' } });
    await bot.dispatchEvent('contact', m.ctx);
    assert.match(m.replies[0].text, /Uzbekistan phone number \(\+998\) verified/i);
    assert.equal(storage.getUser(7102).phone_number, '+998911234567');

    m = makeMockCtx({ from: legacyForeign, text: '/quiz', chatMemberStatus: 'member' });
    await bot.dispatchCommand('quiz', m.ctx);
    assert.match(m.replies[0].text, /Chemistry Exam Ready/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// -------------------- 8. ANSWER DISPLAY, PROTECT_CONTENT & 45-MIN MINI APP EXAM TESTS --------------------

function signMockInitData(userObj, botToken, authDateSec) {
  const params = new URLSearchParams();
  params.set('auth_date', String(authDateSec));
  params.set('query_id', 'AAHdF6IQAAAAAN0XohDhrOrc');
  params.set('user', JSON.stringify(userObj));
  const pairs = [];
  for (const [k, v] of params.entries()) pairs.push([k, v]);
  pairs.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const dcs = pairs.map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const hash = crypto.createHmac('sha256', secret).update(dcs).digest('hex');
  params.set('hash', hash);
  return params.toString();
}

test('app-only mode: /quiz opens 45-min Mini App, /practice redirects to /quiz, and old chat buttons redirect to app', async () => {
  const tmpDir = makeTempDir();
  try {
    const nowTime = new Date('2026-05-04T10:00:00Z');
    const app = createBot({
      token: 'TEST_TOKEN_WEBAPP_UI',
      TelegrafClass: MockTelegraf,
      studentsData: SYNTHETIC_STUDENTS,
      questionPool: TEST_QUESTION_POOL,
      usersFile: path.join(tmpDir, 'users.json'),
      progressDir: path.join(tmpDir, 'progress'),
      dailyLimit: 10,
      examDurationMinutes: 45,
      resetHour: 13,
      webAppUrl: 'https://exam-demo.up.railway.app',
      now: () => nowTime
    });

    const { bot, storage } = app;
    const student = { id: 7201, username: 'chem_star', first_name: 'Xadicha' };
    storage.upsertUser(
      student,
      {
        verified: true,
        student_id: 'DEMO1001',
        verified_full_name: 'QODIROVA XADICHA',
        phone_number: '+998901234567'
      },
      nowTime
    );

    // 1. /quiz sends the 45-min Mini App WebApp button with protect_content & 13:00 reset notice
    let m = makeMockCtx({ from: student, text: '/quiz', chatMemberStatus: 'member' });
    await bot.dispatchCommand('quiz', m.ctx);
    assert.match(m.replies[0].text, /45 minutes/);
    assert.match(m.replies[0].text, /13:00 Asia\/Tashkent/);
    assert.equal(m.replies[0].extra.protect_content, true);
    const btn = m.replies[0].extra.reply_markup.inline_keyboard[0][0];
    assert.equal(btn.web_app.url, 'https://exam-demo.up.railway.app');

    // 2. /practice redirects to /quiz (app-only mode)
    m = makeMockCtx({ from: student, text: '/practice', chatMemberStatus: 'member' });
    await bot.dispatchCommand('practice', m.ctx);
    assert.match(m.replies[0].text, /Send \/quiz to open/i);

    // 3. Tapping any old chat answer button redirects to the Exam App
    m = makeMockCtx({ from: student, callbackData: 'ans_old1_0_0' });
    await bot.dispatchAction('ans_old1_0_0', m.ctx);
    assert.equal(m.cbAnswers.length, 1);
    assert.match(m.cbAnswers[0].text, /Exam App/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('shared daily question deck: 13:00 Tashkent reset, identical set for all students, full-pool cycle & reuse', () => {
  // Build a realistic 134-question pool (matching production Supabase bank size)
  const pool134 = Array.from({ length: 134 }, (_, idx) => ({
    id: `chem_q_${String(idx + 1).padStart(3, '0')}`,
    text: `Question ${idx + 1}`,
    options: [
      { label: 'a', text: 'A' },
      { label: 'b', text: 'B' },
      { label: 'c', text: 'C' },
      { label: 'd', text: 'D' }
    ],
    correctOffset: idx % 4
  }));

  const deckA = createDailyQuestionDeck({
    questionPool: pool134,
    dailyLimit: 10,
    timeZone: 'Asia/Tashkent',
    resetHour: 13,
    seed: 'test-fixed-seed-2026'
  });
  // Independent instance simulating Railway restart
  const deckB = createDailyQuestionDeck({
    questionPool: pool134,
    dailyLimit: 10,
    timeZone: 'Asia/Tashkent',
    resetHour: 13,
    seed: 'test-fixed-seed-2026'
  });

  // 1. Same exam day (14:00 Tashkent May 10 vs 12:59 Tashkent May 11) -> EXACT same 10 questions
  const tMay10Afternoon = new Date('2026-05-10T09:00:00Z'); // 14:00 Tashkent May 10
  const tMay11Before13 = new Date('2026-05-11T07:59:59Z'); // 12:59:59 Tashkent May 11
  const tMay11At13 = new Date('2026-05-11T08:00:00Z'); // 13:00:00 Tashkent May 11

  const set1 = deckA.getDailyQuestions(tMay10Afternoon);
  const set1Restart = deckB.getDailyQuestions(tMay11Before13);
  const set2 = deckA.getDailyQuestions(tMay11At13);

  assert.equal(set1.examDayKey, '2026-05-10');
  assert.equal(set1Restart.examDayKey, '2026-05-10');
  assert.deepEqual(
    set1.questions.map((q) => q.id),
    set1Restart.questions.map((q) => q.id),
    'All students on the same exam day (even across server restarts) must receive identical questions'
  );
  assert.equal(set2.examDayKey, '2026-05-11');
  assert.notDeepEqual(
    set1.questions.map((q) => q.id),
    set2.questions.map((q) => q.id),
    'Questions must rotate at 13:00 Asia/Tashkent'
  );

  // 2. Full-pool cycling across 28 days (280 slots across 134 questions -> >2 complete cycles)
  const countsCycle1 = new Map();
  const countsTotal = new Map();

  for (let d = 0; d < 28; d += 1) {
    const dt = new Date(Date.UTC(2026, 0, 1 + d, 9, 0, 0)); // 14:00 Tashkent each day
    const { questions } = deckA.getDailyQuestions(dt);
    assert.equal(questions.length, 10);
    // Zero duplicates within a single day
    assert.equal(new Set(questions.map((q) => q.id)).size, 10);

    for (const q of questions) {
      countsTotal.set(q.id, (countsTotal.get(q.id) || 0) + 1);
      if (d < 14) {
        countsCycle1.set(q.id, (countsCycle1.get(q.id) || 0) + 1);
      }
    }
  }

  // Every single one of the 134 questions MUST be used in the first 14 days (140 slots)
  assert.equal(countsCycle1.size, 134, 'All 134 questions must be used before cycle completes');
  // By day 28 (280 slots), every single question MUST have been reused (used >= 2 times)
  for (const q of pool134) {
    assert.ok(
      (countsTotal.get(q.id) || 0) >= 2,
      `Question ${q.id} should be reused in subsequent cycles (seen ${countsTotal.get(q.id) || 0} times)`
    );
  }
});

test('Mini App 45-min exam server: HMAC auth, hidden answer key, submit-all, left_app auto-finish, idempotency, and timeout', async () => {
  const token = '999999:TEST_WEBAPP_SECRET_TOKEN';
  let currentTime = new Date('2026-05-05T10:00:00Z');
  const authDateSec = Math.floor(currentTime.getTime() / 1000);
  const studentTg = { id: 7301, username: 'miniapp_student', first_name: 'Bekhruz' };

  // Verify HMAC helper directly
  const validInitData = signMockInitData(studentTg, token, authDateSec);
  const okAuth = verifyTelegramInitData(validInitData, token, { now: () => currentTime });
  assert.equal(okAuth.ok, true);
  assert.equal(okAuth.user.id, 7301);

  const tampered = validInitData.replace('miniapp_student', 'evil_hacker');
  assert.equal(verifyTelegramInitData(tampered, token, { now: () => currentTime }).ok, false);

  const mockSupabase = createMockSupabase({
    roi_chem_questions: TEST_QUESTION_POOL.map((q) => ({
      id: q.id,
      question_text: q.text,
      options: q.options,
      correct_offset: q.correctOffset
    })),
    ttpu_roster: [
      {
        student_id: 'DEMO1002',
        full_name: 'KARIMOV BEKHRUZ FARHODOVICH',
        group_code: 'DEMO-26',
        study_year: 1,
        faculty: 'Demo Engineering'
      }
    ]
  });

  const sentSummaries = [];
  const app = await bootstrapBot({
    token,
    TelegrafClass: MockTelegraf,
    supabaseClient: mockSupabase,
    dailyLimit: 10,
    examDurationMinutes: 45,
    webAppUrl: 'https://exam.example.test',
    telegramClient: {
      async getChatMember() {
        return { status: 'member' };
      }
    },
    sendTelegramSummary: async (uid, text) => {
      sentSummaries.push({ uid, text });
    },
    now: () => currentTime
  });

  // Seed verified student with valid +998 phone
  await app.storage.upsertUser(
    studentTg,
    {
      verified: true,
      student_id: 'DEMO1002',
      verified_full_name: 'KARIMOV BEKHRUZ FARHODOVICH',
      student_group: 'DEMO-26',
      phone_number: '+998901234567'
    },
    currentTime
  );

  // Spin up ephemeral local HTTP server
  await new Promise((resolve) => app.webApp.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.webApp.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Health & HTML delivery with anti-copy / watermark / auto-finish
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    assert.equal((await healthRes.json()).ok, true);

    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /visibilitychange/);
    assert.doesNotMatch(html, /watermarkLayer/);
    assert.match(html, /13:00/);
    assert.match(html, /@media print/);
    assert.match(html, /disableVerticalSwipes/);

    // 2. Forged initData rejected with 401
    const badStatus = await fetch(`${baseUrl}/api/exam/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ initData: tampered })
    });
    assert.equal(badStatus.status, 401);

    // 3. Start 45-min exam -> 10 questions, 2700s timer, ZERO correctOffset leaked to client!
    const startRes = await fetch(`${baseUrl}/api/exam/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ initData: validInitData })
    });
    assert.equal(startRes.status, 200);
    const startBody = await startRes.json();
    assert.equal(startBody.ok, true);
    assert.equal(startBody.exam.durationSeconds, 2700);
    assert.equal(startBody.exam.questions.length, 10);
    assert.equal(JSON.stringify(startBody.exam).includes('correctOffset'), false);

    // 3b. A second student starting on the SAME exam day gets the EXACT SAME 10 questions!
    const student2Tg = { id: 7302, username: 'miniapp_student_2', first_name: 'Xadicha' };
    await app.storage.upsertUser(
      student2Tg,
      {
        verified: true,
        student_id: 'DEMO1001',
        verified_full_name: 'QODIROVA XADICHA',
        student_group: 'DEMO-23',
        phone_number: '+998901234568'
      },
      currentTime
    );
    const validInitData2 = signMockInitData(student2Tg, token, authDateSec);
    const startBody2 = await (
      await fetch(`${baseUrl}/api/exam/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ initData: validInitData2 })
      })
    ).json();
    assert.deepEqual(
      startBody.exam.questions.map((q) => q.id),
      startBody2.exam.questions.map((q) => q.id),
      'Two different students taking the exam on the same day must receive the exact same daily questions'
    );

    // Find ground truth from server examManager for Q0 (correct) and Q1 (wrong)
    const activeServerExam = app.examManager.getActiveExam(7301);
    const q0Correct = activeServerExam.questions[0].correctOffset;
    const q1Wrong = (activeServerExam.questions[1].correctOffset + 1) % 5;

    // 4. Draft auto-save
    const saveRes = await fetch(`${baseUrl}/api/exam/save`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        initData: validInitData,
        examId: startBody.exam.examId,
        answers: { 0: q0Correct, 1: q1Wrong }
      })
    });
    const saveBody = await saveRes.json();
    assert.equal(saveBody.ok, true);
    assert.equal(saveBody.savedCount, 2);

    // 5. Auto-finish on leaving app (`reason: 'left_app'`) via text/plain (simulating navigator.sendBeacon)
    currentTime = new Date('2026-05-05T10:05:30Z');
    const submitRes = await fetch(`${baseUrl}/api/exam/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      body: JSON.stringify({
        initData: validInitData,
        examId: startBody.exam.examId,
        answers: { 0: q0Correct, 1: q1Wrong },
        reason: 'left_app'
      })
    });
    const submitBody = await submitRes.json();
    assert.equal(submitBody.ok, true);
    assert.equal(submitBody.alreadySubmitted, false);
    assert.equal(submitBody.result.reason, 'left_app');
    assert.equal(submitBody.result.score, 1);
    assert.equal(submitBody.result.total, 10);
    assert.equal(submitBody.result.answeredCount, 2);
    assert.equal(submitBody.result.unansweredCount, 8);
    assert.equal(submitBody.result.review.length, 10);
    // Review exposes full correct answer even for Q0 where student got it right
    assert.equal(submitBody.result.review[0].isCorrect, true);
    assert.equal(
      submitBody.result.review[0].correctText,
      activeServerExam.questions[0].options[q0Correct].text
    );

    // Verify Supabase storage persisted all 10 questions & Telegram summary sent once
    const afterUser = await app.storage.getUser(7301);
    assert.equal(afterUser.questions_today, 10);
    assert.equal(afterUser.total_solved, 10);
    assert.equal(afterUser.total_correct, 1);
    assert.equal(mockSupabase.tables.roi_bot_progress.length, 10);
    assert.equal(sentSummaries.length, 1);
    assert.match(sentSummaries[0].text, /Auto-finished \(left exam app\)/);
    assert.match(sentSummaries[0].text, /1\. ✅ Correct —/);

    // 6. Duplicate submit (e.g. pagehide right after visibilitychange) is idempotent -> zero double counting
    const dupRes = await fetch(`${baseUrl}/api/exam/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        initData: validInitData,
        examId: startBody.exam.examId,
        answers: { 0: q0Correct, 1: q1Wrong },
        reason: 'left_app'
      })
    });
    const dupBody = await dupRes.json();
    assert.equal(dupBody.ok, true);
    assert.equal(dupBody.alreadySubmitted, true);
    assert.equal((await app.storage.getUser(7301)).questions_today, 10);
    assert.equal(mockSupabase.tables.roi_bot_progress.length, 10);
    assert.equal(sentSummaries.length, 1);

    // 7. Next day (Asia/Tashkent rollover): start a second exam and verify 45-min server-side timeout auto-finishes it
    currentTime = new Date('2026-05-06T10:00:00Z');
    const day2InitData = signMockInitData(
      studentTg,
      token,
      Math.floor(currentTime.getTime() / 1000)
    );
    const start2 = await (
      await fetch(`${baseUrl}/api/exam/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ initData: day2InitData })
      })
    ).json();
    assert.equal(start2.ok, true);

    // Jump 46 minutes into the future -> server forces 'timeout' on save
    currentTime = new Date('2026-05-06T10:46:00Z');
    const lateSave = await (
      await fetch(`${baseUrl}/api/exam/save`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          initData: day2InitData,
          examId: start2.exam.examId,
          answers: { 0: 0 }
        })
      })
    ).json();
    assert.equal(lateSave.ok, true);
    assert.equal(lateSave.finished, true);
    assert.equal(lateSave.result.reason, 'timeout');
  } finally {
    await new Promise((resolve) => app.webApp.server.close(resolve));
  }
});
