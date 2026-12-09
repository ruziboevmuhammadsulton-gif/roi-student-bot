'use strict';

const fs = require('fs');
const path = require('path');

require('dotenv').config({ path: path.join(__dirname, '.env') });

const { Telegraf, Markup } = require('telegraf');
const {
  DEFAULT_STUDENTS_FILE,
  loadStudents,
  normalizeStudentId,
  normalizeUzbekPhoneNumber,
  isValidUzbekPhoneNumber,
  verifyStudent
} = require('./src/verifier');
const {
  DEFAULT_TIMEZONE,
  isValidNumericUserId,
  createStorage
} = require('./src/storage');
const {
  ANSWER_CALLBACK_REGEX,
  parseAnswerCallbackData,
  createSessionManager
} = require('./src/quiz');
const {
  DEFAULT_EXAM_DURATION_SECONDS,
  createExamManager
} = require('./src/examManager');
const { createWebAppServer } = require('./src/webapp');
const {
  createSupabaseClient,
  loadQuestionsFromSupabase,
  loadStudentsFromSupabase,
  createSupabaseStorage
} = require('./src/supabaseStore');
const {
  computeDetailedStats,
  formatStatsMessage,
  formatStudentsPage,
  formatTodayMessage,
  findUserByQuery,
  findRosterStudentsByQuery,
  formatRosterStudentMessage,
  formatGroupReport,
  formatStudentDetailMessage,
  buildStatsCsv
} = require('./src/analytics');

const BUNDLED_QUESTIONS_FILE = path.join(__dirname, 'data', 'questions.js');
const FALLBACK_QUESTIONS_FILE = path.join(__dirname, '..', 'on comp', 'questions.js');
const DEFAULT_QUESTIONS_FILE = fs.existsSync(BUNDLED_QUESTIONS_FILE)
  ? BUNDLED_QUESTIONS_FILE
  : FALLBACK_QUESTIONS_FILE;
const VALID_MEMBER_STATUSES = ['creator', 'administrator', 'member', 'restricted'];

function parseAdminUsernames(raw) {
  if (!raw) return [];
  const items = Array.isArray(raw) ? raw : String(raw).split(',');
  return items
    .map((x) => String(x).trim().replace(/^@+/, '').toLowerCase())
    .filter(Boolean);
}

function parseAdminIds(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.map((x) => String(x).trim()).filter(Boolean);
  return String(raw)
    .split(',')
    .map((x) => x.trim())
    .filter((x) => /^\d+$/.test(x));
}

function normalizeWebAppUrl(raw) {
  if (!raw) return '';
  let str = String(raw).trim();
  if (!str) return '';
  if (!/^https?:\/\//i.test(str)) {
    str = `https://${str}`;
  }
  return str.replace(/\/+$/, '');
}

function loadConfig(overrides = {}) {
  const dailyLimitRaw = overrides.dailyLimit ?? process.env.DAILY_LIMIT ?? '10';
  const dailyLimit = Math.max(1, Number.parseInt(dailyLimitRaw, 10) || 10);
  const examMinutesRaw = overrides.examDurationMinutes ?? process.env.EXAM_DURATION_MINUTES ?? '45';
  const examDurationMinutes = Math.max(1, Number.parseInt(examMinutesRaw, 10) || 45);
  const portRaw = overrides.port ?? process.env.PORT ?? '3000';
  const port = Number.parseInt(portRaw, 10) || 3000;
  const rawWebAppUrl =
    overrides.webAppUrl !== undefined
      ? overrides.webAppUrl
      : process.env.WEBAPP_URL || process.env.RAILWAY_PUBLIC_DOMAIN || '';
  const authorizedUserRaw =
    overrides.authorizedUsers ??
    overrides.authorizedUser ??
    process.env.AUTHORIZED_USERS ??
    process.env.AUTHORIZED_USER ??
    'creador_de_ley';
  const authorizedUsers = parseAdminUsernames(authorizedUserRaw);

  return {
    token: overrides.token ?? process.env.BOT_TOKEN ?? '',
    requiredChannel: overrides.requiredChannel ?? process.env.REQUIRED_CHANNEL ?? '@study_with_Roi',
    requiredChannelUrl:
      overrides.requiredChannelUrl ?? process.env.REQUIRED_CHANNEL_URL ?? 'https://t.me/study_with_Roi',
    authorizedUser: authorizedUsers[0] || '',
    authorizedUsers,
    adminIds: parseAdminIds(overrides.adminIds ?? process.env.ADMIN_IDS ?? ''),
    dailyLimit,
    examDurationMinutes,
    examDurationSeconds: examDurationMinutes * 60 || DEFAULT_EXAM_DURATION_SECONDS,
    webAppUrl: normalizeWebAppUrl(rawWebAppUrl),
    port,
    resetTimezone: overrides.resetTimezone ?? process.env.RESET_TIMEZONE ?? DEFAULT_TIMEZONE,
    dataDir: overrides.dataDir ?? process.env.DATA_DIR ?? '',
    supabaseUrl: overrides.supabaseUrl ?? process.env.SUPABASE_URL ?? '',
    supabaseSecretKey:
      overrides.supabaseSecretKey ??
      process.env.SUPABASE_SECRET_KEY ??
      process.env.SUPABASE_SERVICE_ROLE_KEY ??
      '',
    supabaseRosterTable:
      overrides.supabaseRosterTable ?? process.env.SUPABASE_ROSTER_TABLE ?? 'ttpu_roster',
    supabaseQuestionsTable:
      overrides.supabaseQuestionsTable ??
      process.env.SUPABASE_QUESTIONS_TABLE ??
      'roi_chem_questions'
  };
}

/**
 * Create and wire the Telegraf bot instance without launching it.
 * Dependencies are injectable for offline unit and integration testing.
 */
function createBot(options = {}) {
  const config = loadConfig(options.config || options);
  if (!config.token) {
    throw new Error('BOT_TOKEN is required. Set BOT_TOKEN in student_bot/.env or pass options.token.');
  }

  const TelegrafClass = options.TelegrafClass || Telegraf;
  const now = typeof options.now === 'function' ? options.now : () => new Date();

  const questionPool = options.questionPool || require(DEFAULT_QUESTIONS_FILE);
  if (!Array.isArray(questionPool) || questionPool.length === 0) {
    throw new Error('Question pool is empty or could not be loaded from ../on comp/questions.js.');
  }

  let studentsData = options.studentsData || null;
  if (!studentsData) {
    const studentsFile = options.studentsFile || DEFAULT_STUDENTS_FILE;
    if (!fs.existsSync(studentsFile)) {
      throw new Error(
        `Student dataset not found at ${studentsFile}. Run "python scripts/extract_students.py" first.`
      );
    }
    studentsData = loadStudents(studentsFile);
  }

  const resolvedUsersFile =
    options.usersFile || (config.dataDir ? path.join(config.dataDir, 'users.json') : undefined);
  const resolvedProgressDir =
    options.progressDir || (config.dataDir ? path.join(config.dataDir, 'progress') : undefined);

  const storage =
    options.storage ||
    createStorage({
      usersFile: resolvedUsersFile,
      progressDir: resolvedProgressDir,
      timeZone: config.resetTimezone
    });

  const sessionManager = createSessionManager({
    questionPool,
    dailyLimit: config.dailyLimit,
    rng: options.rng,
    idGenerator: options.idGenerator
  });

  const examManager = createExamManager({
    questionPool,
    dailyLimit: config.dailyLimit,
    durationSeconds: config.examDurationSeconds,
    rng: options.rng,
    idGenerator: options.examIdGenerator
  });

  // In-memory registration state machine per Telegram user ID:
  // { step: 'AWAITING_PHONE' | 'AWAITING_STUDENT_ID' | 'AWAITING_FULL_NAME', studentId?: string }
  const regStates = new Map();

  const bot = new TelegrafClass(config.token);

  async function checkChannelSubscriptionById(userId, storedUser, telegramClient = bot.telegram) {
    if (storedUser && storedUser.is_allowed === true) {
      return { ok: true };
    }
    try {
      const member = await telegramClient.getChatMember(config.requiredChannel, userId);
      if (member && VALID_MEMBER_STATUSES.includes(member.status)) {
        return { ok: true };
      }
      return { ok: false, reason: 'NOT_MEMBER' };
    } catch (err) {
      console.error('Error checking channel subscription:', err.message || err);
      return { ok: false, reason: 'API_ERROR' };
    }
  }

  const webApp = createWebAppServer({
    config,
    storage,
    examManager,
    checkChannelSubscriptionById: (userId, storedUser) =>
      checkChannelSubscriptionById(userId, storedUser, options.telegramClient || bot.telegram),
    sendTelegramSummary:
      options.sendTelegramSummary ||
      (async (userId, text) => {
        if (bot.telegram && typeof bot.telegram.sendMessage === 'function') {
          await bot.telegram.sendMessage(userId, text, { protect_content: true });
        }
      }),
    now
  });

  function isAdmin(tgUser) {
    if (!tgUser) return false;
    if (
      config.authorizedUsers.length > 0 &&
      tgUser.username &&
      config.authorizedUsers.includes(String(tgUser.username).trim().replace(/^@+/, '').toLowerCase())
    ) {
      return true;
    }
    if (config.adminIds.length > 0 && config.adminIds.includes(String(tgUser.id))) {
      return true;
    }
    return false;
  }

  async function requireAdminPrivate(ctx) {
    if (!isAdmin(ctx.from)) return false;
    if (ctx.chat && ctx.chat.type && ctx.chat.type !== 'private') {
      await ctx.reply(
        '🔒 Confidential admin analytics are only available in private chat with the bot.'
      );
      return false;
    }
    return true;
  }

  async function loadDetailedStats() {
    const users = await storage.getUsers();
    return computeDetailedStats(users, {
      now: now(),
      timeZone: config.resetTimezone,
      rosterTotal: studentsData.total_students
    });
  }

  async function startVerificationFlow(ctx, introText = null) {
    const user = ctx.from;
    const storedUser = await storage.upsertUser(user, {}, now());

    if (storedUser.verified && isValidUzbekPhoneNumber(storedUser.phone_number)) {
      regStates.delete(user.id);
      return ctx.reply(
        `✅ You are already verified!\n\n` +
          `Student ID: ${storedUser.student_id}\n` +
          `Name: ${storedUser.verified_full_name}\n` +
          (storedUser.student_group ? `Group: ${storedUser.student_group}\n` : '') +
          `\nType /quiz to start practicing or /profile to view your stats.`,
        Markup.removeKeyboard()
      );
    }

    const prefix = introText ? `${introText}\n\n` : '';

    if (!isValidUzbekPhoneNumber(storedUser.phone_number)) {
      regStates.set(user.id, { step: 'AWAITING_PHONE' });
      return ctx.reply(
        `${prefix}Step 1/3 — Phone Verification (+998 only):\n` +
          `Please share your own real Uzbekistan phone number (+998...) using the button below.\n` +
          `Foreign phone numbers are not accepted.\n` +
          `(Send /cancel anytime to stop.)`,
        Markup.keyboard([[Markup.button.contactRequest('📱 Share Phone Number')]])
          .oneTime()
          .resize()
      );
    }

    regStates.set(user.id, { step: 'AWAITING_STUDENT_ID' });
    return ctx.reply(
      `${prefix}Step 2/3 — Student ID:\n` +
        `Please enter your Student ID (for example: U12345 or AD12345).\n` +
        `(Send /cancel anytime to stop.)`,
      Markup.removeKeyboard()
    );
  }

  async function checkChannelSubscription(ctx, storedUser) {
    return checkChannelSubscriptionById(ctx.from.id, storedUser, ctx.telegram);
  }

  async function sendCurrentQuestion(ctx, session) {
    const formatted = sessionManager.formatCurrentQuestion(session);
    if (!formatted) return;

    const inlineButtons = formatted.buttons.map((b) =>
      Markup.button.callback(b.label, b.callbackData)
    );

    await ctx.reply(formatted.text, {
      ...Markup.inlineKeyboard([inlineButtons]),
      protect_content: true
    });
  }

  async function sendQuizSummary(ctx, score, total, updatedUser) {
    const percentage = total > 0 ? Math.round((score / total) * 100) : 0;
    const remaining = updatedUser.is_allowed
      ? 'Unlimited (Admin)'
      : `${Math.max(0, config.dailyLimit - updatedUser.questions_today)}/${config.dailyLimit}`;

    let praise = 'Keep practicing! 📚';
    if (percentage === 100) praise = 'Excellent work! 🌟';
    else if (percentage >= 70) praise = 'Good job! 👍';

    const msg =
      `🎉 Quiz Finished!\n\n` +
      `Score: ${score}/${total} (${percentage}%) — ${praise}\n` +
      `Remaining today: ${remaining} (resets 00:00 ${config.resetTimezone})\n\n` +
      `Type /quiz for the ${config.examDurationMinutes}-min exam app, /practice for chat mode, or /profile to view your stats.`;

    await ctx.reply(msg, { protect_content: true });
  }

  // -------------------- USER COMMANDS --------------------

  bot.command('start', async (ctx) => {
    const storedUser = await storage.upsertUser(ctx.from, {}, now());
    await storage.syncDailyQuota(ctx.from.id, now());

    const adminHint =
      isAdmin(ctx.from) && (!ctx.chat || !ctx.chat.type || ctx.chat.type === 'private')
        ? '\n\n🛡 Admin access active — send /admin for confidential statistics & user reports.'
        : '';

    if (storedUser.verified) {
      regStates.delete(ctx.from.id);
      const quizLine = config.webAppUrl
        ? `/quiz — Open ${config.examDurationMinutes}-min Chemistry Exam App (all questions at once)\n/practice — Quick 1-by-1 chat quiz\n`
        : `/quiz — Start a chemistry quiz\n/practice — Quick 1-by-1 chat quiz\n`;
      return ctx.reply(
        `🧪 Welcome back, ${storedUser.verified_full_name}!\n\n` +
          `Student ID: ${storedUser.student_id}\n` +
          `Daily Limit: ${config.dailyLimit} questions/day (resets at 00:00 ${config.resetTimezone}).\n\n` +
          `Commands:\n` +
          quizLine +
          `/profile — View your profile & daily quota` +
          adminHint,
        Markup.removeKeyboard()
      );
    }

    return startVerificationFlow(
      ctx,
      `🧪 Welcome to the Chemistry Exam Prep Bot!\n` +
        `Access is restricted to verified students (Daily limit: ${config.dailyLimit} questions/day).\n` +
        `Let's complete a quick 3-step student verification.` +
        adminHint
    );
  });

  bot.command('verify', async (ctx) => {
    return startVerificationFlow(ctx);
  });

  bot.command('cancel', async (ctx) => {
    const hadReg = regStates.delete(ctx.from.id);
    if (hadReg) {
      return ctx.reply(
        '❌ Verification cancelled. You can restart anytime with /verify.',
        Markup.removeKeyboard()
      );
    }
    return ctx.reply('ℹ️ There is no active verification to cancel.', Markup.removeKeyboard());
  });

  bot.command('profile', async (ctx) => {
    await storage.upsertUser(ctx.from, {}, now());
    const storedUser = await storage.syncDailyQuota(ctx.from.id, now());

    if (!storedUser.verified) {
      return ctx.reply(
        '🔒 Your account is not verified yet.\nType /verify to link your Student ID.'
      );
    }

    const totalSolved = storedUser.total_solved || 0;
    const totalCorrect = storedUser.total_correct || 0;
    const accuracy = totalSolved > 0 ? `${Math.round((totalCorrect / totalSolved) * 100)}%` : 'N/A';

    const lines = [
      '👤 Student Profile',
      '',
      `Student ID: ${storedUser.student_id}`,
      `Full Name: ${storedUser.verified_full_name}`
    ];
    if (storedUser.student_group) lines.push(`Group: ${storedUser.student_group}`);
    if (storedUser.student_faculty) lines.push(`Faculty: ${storedUser.student_faculty}`);
    lines.push('');
    lines.push(
      `Today's Usage: ${storedUser.questions_today}/${config.dailyLimit}` +
        (storedUser.is_allowed ? ' (Admin bypass)' : '')
    );
    lines.push(`Total Solved: ${totalSolved} (Correct: ${totalCorrect}, Accuracy: ${accuracy})`);
    lines.push(`Daily Reset: 00:00 (${config.resetTimezone})`);

    return ctx.reply(lines.join('\n'));
  });

  async function validateQuizEligibility(ctx) {
    await storage.upsertUser(ctx.from, {}, now());
    const storedUser = await storage.syncDailyQuota(ctx.from.id, now());

    // 1. Must be verified student
    if (!storedUser.verified) {
      await startVerificationFlow(
        ctx,
        '🔒 You must verify your Student ID before taking a chemistry quiz.'
      );
      return { ok: false };
    }

    // 1b. Must have a confirmed real Uzbekistan (+998) phone number
    if (!storedUser.is_allowed && !isValidUzbekPhoneNumber(storedUser.phone_number)) {
      regStates.set(ctx.from.id, { step: 'AWAITING_PHONE' });
      await ctx.reply(
        '🔒 Only real Uzbekistan phone numbers starting with +998 are allowed.\n' +
          'Please confirm your own +998 phone number using the button below to continue.',
        Markup.keyboard([[Markup.button.contactRequest('📱 Share Phone Number')]])
          .oneTime()
          .resize()
      );
      return { ok: false };
    }

    regStates.delete(ctx.from.id);

    // 2. Must be subscribed to required channel (unless admin bypass)
    const sub = await checkChannelSubscription(ctx, storedUser);
    if (!sub.ok) {
      if (sub.reason === 'NOT_MEMBER') {
        await ctx.reply(
          `🔒 You must join our channel ${config.requiredChannel} to take the quiz.`,
          Markup.inlineKeyboard([
            [Markup.button.url('Join Channel', config.requiredChannelUrl)],
            [Markup.button.callback('✅ I have joined', 'check_subscription')]
          ])
        );
        return { ok: false };
      }
      await ctx.reply(
        `⚠️ I cannot verify your subscription to ${config.requiredChannel} right now.\n` +
          `Please make sure the bot is an admin in the channel and try again.`
      );
      return { ok: false };
    }

    // 3. Check daily quota (Asia/Tashkent)
    const remaining = storedUser.is_allowed
      ? config.dailyLimit
      : Math.max(0, config.dailyLimit - storedUser.questions_today);

    if (!storedUser.is_allowed && remaining <= 0) {
      await ctx.reply(
        `🚫 Daily limit reached (${config.dailyLimit}/${config.dailyLimit}). Come back tomorrow!`
      );
      return { ok: false };
    }

    return { ok: true, storedUser, remaining };
  }

  async function startChatQuiz(ctx, remaining) {
    const quizCount = Math.min(config.dailyLimit, remaining);
    const session = sessionManager.startSession(ctx.from.id, quizCount);
    if (!session) {
      return ctx.reply('⚠️ No questions are currently available.');
    }

    await ctx.reply(
      `🧪 Starting Chemistry Quiz! (${session.questions.length} question${
        session.questions.length === 1 ? '' : 's'
      })`,
      { protect_content: true }
    );
    return sendCurrentQuestion(ctx, session);
  }

  bot.command('quiz', async (ctx) => {
    const gate = await validateQuizEligibility(ctx);
    if (!gate.ok) return;

    if (config.webAppUrl) {
      const qCount = Math.min(config.dailyLimit, gate.remaining);
      return ctx.reply(
        `🧪 Chemistry Proctored Exam Ready!\n\n` +
          `• Questions: ${qCount}\n` +
          `• Time Limit: ${config.examDurationMinutes} minutes\n` +
          `• Submit all answers together & see the full correct answer key at the end\n` +
          `• 🚨 Leaving/switching out of the exam app automatically finishes & submits your exam\n\n` +
          `Tap the button below to launch the exam app (or send /practice for quick 1-by-1 chat mode).`,
        {
          ...Markup.inlineKeyboard([
            [Markup.button.webApp(`🧪 Open ${config.examDurationMinutes}-Min Exam App`, config.webAppUrl)]
          ]),
          protect_content: true
        }
      );
    }

    return startChatQuiz(ctx, gate.remaining);
  });

  bot.command('practice', async (ctx) => {
    const gate = await validateQuizEligibility(ctx);
    if (!gate.ok) return;
    return startChatQuiz(ctx, gate.remaining);
  });

  // -------------------- ADMIN COMMANDS (CONFIDENTIAL, PRIVATE DM ONLY) --------------------

  bot.command('admin', async (ctx) => {
    if (!(await requireAdminPrivate(ctx))) return;

    return ctx.reply(
      `🛡 Confidential Admin Console\n\n` +
        `User & Group Lookup:\n` +
        `/info <id | @user | phone | name> — Full confidential report for any student/user (aliases: /find, /whois, /student)\n` +
        `/group <group_code> — Group participation, average score & students list\n` +
        `Tip: You can also forward any user's message here to inspect their profile & stats.\n\n` +
        `Analytics & Exports:\n` +
        `/stats — Overall usage, averages, median accuracy & top 5\n` +
        `/students [page] — Ranked list of all users, scores & accuracy\n` +
        `/today — Students active today & today's average\n` +
        `/export_stats — Download CSV spreadsheet of all students & averages\n\n` +
        `Raw Data & Management:\n` +
        `/users — Download raw users.json\n` +
        `/get_progress <tg_id> — Download raw answer log for a Telegram ID\n` +
        `/unlink <student_id> — Unlink a Student ID from its Telegram account`
    );
  });

  bot.command('users', async (ctx) => {
    if (!(await requireAdminPrivate(ctx))) return;

    const users = await storage.getUsers();
    if (users.length > 0) {
      const content = JSON.stringify(users, null, 2);
      return ctx.replyWithDocument({ source: Buffer.from(content, 'utf8'), filename: 'users.json' });
    }
    return ctx.reply('No user data logged yet.');
  });

  bot.command('stats', async (ctx) => {
    if (!(await requireAdminPrivate(ctx))) return;

    const stats = await loadDetailedStats();
    return ctx.reply(formatStatsMessage(stats));
  });

  async function handleStudentsList(ctx) {
    if (!(await requireAdminPrivate(ctx))) return;

    const parts = (ctx.message.text || '').trim().split(/\s+/);
    const page = parts.length >= 2 ? Number.parseInt(parts[1], 10) || 1 : 1;
    const stats = await loadDetailedStats();
    return ctx.reply(formatStudentsPage(stats, { page, dailyLimit: config.dailyLimit }));
  }

  bot.command('students', handleStudentsList);
  bot.command('leaderboard', handleStudentsList);

  bot.command('today', async (ctx) => {
    if (!(await requireAdminPrivate(ctx))) return;

    const stats = await loadDetailedStats();
    return ctx.reply(formatTodayMessage(stats, { dailyLimit: config.dailyLimit }));
  });

  async function replyWithUserDetail(ctx, matchedUser, today) {
    const progressText = await Promise.resolve()
      .then(() => storage.getProgressText(matchedUser.id))
      .catch(() => null);
    return ctx.reply(
      formatStudentDetailMessage(matchedUser, {
        dailyLimit: config.dailyLimit,
        today,
        progressText
      })
    );
  }

  async function handleUserInfoLookup(ctx) {
    if (!(await requireAdminPrivate(ctx))) return;

    const rawText = (ctx.message.text || '').trim();
    const query = rawText.replace(/^\/(?:info|student|whois|find)(?:@\w+)?\s*/i, '').trim();
    if (!query) {
      return ctx.reply(
        '⚠️ Usage: /info <student_id | @username | phone | telegram_id | name>\n\n' +
          'Examples:\n' +
          '• /info U12345\n' +
          '• /info @username\n' +
          '• /info +998901234567\n' +
          '• /info Karimov\n' +
          '• Or forward a user\'s message directly to me here.'
      );
    }

    const stats = await loadDetailedStats();
    const botLookup = findUserByQuery(stats.ranked, query);

    if (botLookup.match) {
      return replyWithUserDetail(ctx, botLookup.match, stats.today);
    }

    if (botLookup.matches.length > 1) {
      const list = botLookup.matches
        .map(
          (u) =>
            `• ${u.displayName}${u.student_id ? ` [${u.student_id}]` : ''} ` +
            `— ${u.totalCorrect}/${u.totalSolved} (ID: ${u.id})`
        )
        .join('\n');
      return ctx.reply(
        `Multiple bot users matched "${query}". Please specify the Student ID or Telegram ID:\n\n${list}`
      );
    }

    // Fallback: search the complete official student roster (even if they haven't used the bot yet)
    const rosterLookup = findRosterStudentsByQuery(studentsData, query);
    if (rosterLookup.match) {
      // Double-check whether this roster Student ID is actually linked to a bot user
      const linked = stats.ranked.find(
        (u) =>
          u.student_id &&
          normalizeStudentId(u.student_id) === normalizeStudentId(rosterLookup.match.student_id)
      );
      if (linked) {
        return replyWithUserDetail(ctx, linked, stats.today);
      }
      return ctx.reply(formatRosterStudentMessage(rosterLookup.match));
    }

    if (rosterLookup.matches.length > 1) {
      const botByStudentId = new Map(
        stats.ranked
          .filter((u) => u.student_id)
          .map((u) => [normalizeStudentId(u.student_id), u])
      );
      const list = rosterLookup.matches
        .map((s) => {
          const linked = botByStudentId.get(normalizeStudentId(s.student_id));
          const status = linked
            ? `✅ Bot: ${linked.totalCorrect}/${linked.totalSolved}`
            : '⏳ Not in bot';
          const grp = s.group ? ` (${s.group})` : '';
          return `• ${s.full_name} [${s.student_id}]${grp} — ${status}`;
        })
        .join('\n');
      return ctx.reply(
        `Multiple students matched "${query}". Send /info <STUDENT_ID> for full details:\n\n${list}`
      );
    }

    return ctx.reply(`❌ No bot user or roster student found matching: ${query}`);
  }

  bot.command('info', handleUserInfoLookup);
  bot.command('student', handleUserInfoLookup);
  bot.command('whois', handleUserInfoLookup);
  bot.command('find', handleUserInfoLookup);

  bot.command('group', async (ctx) => {
    if (!(await requireAdminPrivate(ctx))) return;

    const rawText = (ctx.message.text || '').trim();
    const groupQuery = rawText.replace(/^\/group(?:@\w+)?\s*/i, '').trim();
    const stats = await loadDetailedStats();
    return ctx.reply(formatGroupReport(stats, studentsData, groupQuery, { dailyLimit: config.dailyLimit }));
  });

  bot.command('export_stats', async (ctx) => {
    if (!(await requireAdminPrivate(ctx))) return;

    const stats = await loadDetailedStats();
    if (stats.totalUsers === 0) {
      return ctx.reply('No user data logged yet to export.');
    }

    const csv = buildStatsCsv(stats);
    return ctx.replyWithDocument({
      source: Buffer.from(csv, 'utf8'),
      filename: `chemistry_bot_stats_${stats.today}.csv`
    });
  });

  bot.command('get_progress', async (ctx) => {
    if (!(await requireAdminPrivate(ctx))) return;

    const parts = (ctx.message.text || '').trim().split(/\s+/);
    if (parts.length < 2) {
      return ctx.reply('⚠️ Usage: /get_progress <user_id>');
    }

    const targetId = parts[1];
    if (!isValidNumericUserId(targetId)) {
      return ctx.reply('❌ Invalid user ID. Must contain digits only.');
    }

    const content = await storage.getProgressText(targetId);
    if (content) {
      return ctx.replyWithDocument({
        source: Buffer.from(content, 'utf8'),
        filename: `progress_${targetId}.txt`
      });
    }
    return ctx.reply(`❌ No progress found for user ID: ${targetId}`);
  });

  bot.command('unlink', async (ctx) => {
    if (!(await requireAdminPrivate(ctx))) return;

    const parts = (ctx.message.text || '').trim().split(/\s+/);
    if (parts.length < 2) {
      return ctx.reply('⚠️ Usage: /unlink <student_id>');
    }

    const targetStudentId = normalizeStudentId(parts.slice(1).join(''));
    const unlinked = await storage.unlinkStudentId(targetStudentId);
    if (!unlinked) {
      return ctx.reply(`❌ No Telegram account is currently linked to Student ID: ${targetStudentId}`);
    }

    regStates.delete(unlinked.id);
    sessionManager.clearSession(unlinked.id);
    return ctx.reply(
      `✅ Unlinked Student ID ${targetStudentId} from Telegram user ${unlinked.id}.`
    );
  });

  // -------------------- CALLBACK ACTIONS --------------------

  bot.action('check_subscription', async (ctx) => {
    const storedUser = await storage.upsertUser(ctx.from, {}, now());
    const sub = await checkChannelSubscription(ctx, storedUser);

    if (sub.ok) {
      await ctx.answerCbQuery('✅ Verified!');
      return ctx.reply('✅ Channel subscription verified! Type /quiz to start.');
    }
    if (sub.reason === 'NOT_MEMBER') {
      return ctx.answerCbQuery('❌ You have not joined the channel yet.', { show_alert: true });
    }
    return ctx.answerCbQuery(
      '⚠️ Cannot verify subscription right now. Please make sure the bot is an admin in the channel.',
      { show_alert: true }
    );
  });

  bot.action(ANSWER_CALLBACK_REGEX, async (ctx) => {
    const userId = ctx.from.id;
    const rawData = ctx.callbackQuery && ctx.callbackQuery.data ? ctx.callbackQuery.data : '';
    const parsed = parseAnswerCallbackData(rawData);
    if (!parsed) {
      return ctx.answerCbQuery('Invalid answer action.');
    }

    await storage.upsertUser(ctx.from, {}, now());
    const storedUser = await storage.syncDailyQuota(userId, now());

    if (!storedUser.is_allowed && storedUser.questions_today >= config.dailyLimit) {
      sessionManager.clearSession(userId);
      await ctx.editMessageReplyMarkup(undefined).catch(() => {});
      await ctx.answerCbQuery('Daily limit reached.');
      return ctx.reply(
        `🚫 Daily limit reached (${config.dailyLimit}/${config.dailyLimit}). Come back tomorrow!`
      );
    }

    const res = sessionManager.submitAnswer(userId, parsed);
    if (!res.ok) {
      return ctx.answerCbQuery('This button is no longer active.');
    }

    // Clear inline buttons on the answered message so it cannot be tapped again
    await ctx.editMessageReplyMarkup(undefined).catch(() => {});

    // Persist quota, totals, and per-user progress log
    const updatedUser = await storage.recordAnswer(userId, res.isCorrect, now());
    await storage.logProgress(userId, res.question.id, res.isCorrect, now());

    const correctAnswerText = `${res.correctOption.label.toUpperCase()}) ${res.correctOption.text}`;
    const chosenAnswerText = res.selectedOption
      ? `${res.selectedOption.label.toUpperCase()}) ${res.selectedOption.text}`
      : '';
    const feedback = res.isCorrect
      ? `✅ Correct!\nAnswer: ${correctAnswerText}`
      : `❌ Incorrect.\nYour answer: ${chosenAnswerText}\n✅ Correct answer: ${correctAnswerText}`;

    await ctx.reply(feedback, { protect_content: true });
    await ctx.answerCbQuery();

    const reachedCap = !updatedUser.is_allowed && updatedUser.questions_today >= config.dailyLimit;
    if (res.finished || reachedCap) {
      if (!res.finished) {
        sessionManager.clearSession(userId);
      }
      return sendQuizSummary(ctx, res.score, res.total, updatedUser);
    }

    const activeSession = sessionManager.getSession(userId);
    return sendCurrentQuestion(ctx, activeSession);
  });

  // -------------------- CONTACT & TEXT INPUT (VERIFICATION FLOW) --------------------

  bot.on('contact', async (ctx) => {
    const contact = ctx.message.contact;
    const user = ctx.from;

    if (!contact || !contact.phone_number || contact.user_id !== user.id) {
      return ctx.reply(
        '❌ Please share your own phone number (+998) using the "📱 Share Phone Number" button below.',
        Markup.keyboard([[Markup.button.contactRequest('📱 Share Phone Number')]])
          .oneTime()
          .resize()
      );
    }

    const normalizedPhone = normalizeUzbekPhoneNumber(contact.phone_number);
    if (!normalizedPhone) {
      regStates.set(user.id, { step: 'AWAITING_PHONE' });
      return ctx.reply(
        '❌ Only real Uzbekistan phone numbers starting with +998 are allowed.\n' +
          'Foreign or invalid phone numbers are not accepted. Please use a Telegram account registered with your own +998 number and tap "📱 Share Phone Number".',
        Markup.keyboard([[Markup.button.contactRequest('📱 Share Phone Number')]])
          .oneTime()
          .resize()
      );
    }

    const updated = await storage.upsertUser(user, { phone_number: normalizedPhone }, now());

    if (updated.verified) {
      regStates.delete(user.id);
      return ctx.reply(
        '✅ Uzbekistan phone number (+998) verified! You can now run /quiz to start practicing.',
        Markup.removeKeyboard()
      );
    }

    regStates.set(user.id, { step: 'AWAITING_STUDENT_ID' });
    return ctx.reply(
      '✅ Phone number verified!\n\n' +
        'Step 2/3 — Student ID:\n' +
        'Please enter your Student ID (for example: U12345 or AD12345).\n' +
        '(Send /cancel anytime to stop.)',
      Markup.removeKeyboard()
    );
  });

  bot.on('text', async (ctx) => {
    const text = (ctx.message.text || '').trim();
    // Never treat slash commands as registration inputs
    if (!text || text.startsWith('/')) return;

    const userId = ctx.from.id;
    const state = regStates.get(userId);
    if (!state) {
      // Admin convenience: forwarding any user's message to the bot in private DM returns their confidential report
      const forwardedUser =
        ctx.message.forward_from ||
        (ctx.message.forward_origin &&
        ctx.message.forward_origin.type === 'user' &&
        ctx.message.forward_origin.sender_user
          ? ctx.message.forward_origin.sender_user
          : null);
      const isHiddenForward =
        !forwardedUser &&
        (Boolean(ctx.message.forward_sender_name) ||
          (ctx.message.forward_origin && ctx.message.forward_origin.type === 'hidden_user'));

      if ((forwardedUser || isHiddenForward) && isAdmin(ctx.from)) {
        if (ctx.chat && ctx.chat.type && ctx.chat.type !== 'private') return;
        if (isHiddenForward) {
          const senderName =
            ctx.message.forward_sender_name ||
            (ctx.message.forward_origin && ctx.message.forward_origin.sender_user_name) ||
            '';
          return ctx.reply(
            `🔒 That user hides their Telegram ID on forwarded messages` +
              (senderName ? ` (shown as "${senderName}")` : '') +
              `.\nTry searching them with: /info ${senderName || '<student_id or @username>'}`
          );
        }
        const stats = await loadDetailedStats();
        const found = stats.ranked.find((u) => Number(u.id) === Number(forwardedUser.id));
        if (!found) {
          const display =
            [forwardedUser.first_name, forwardedUser.last_name].filter(Boolean).join(' ') ||
            (forwardedUser.username ? `@${forwardedUser.username}` : `User ${forwardedUser.id}`);
          return ctx.reply(
            `ℹ️ ${display} (ID: ${forwardedUser.id}${forwardedUser.username ? `, @${forwardedUser.username}` : ''}) has not started the bot yet.`
          );
        }
        return replyWithUserDetail(ctx, found, stats.today);
      }
      return;
    }

    if (state.step === 'AWAITING_PHONE') {
      return ctx.reply(
        '📱 Please tap the "Share Phone Number" button below to confirm your own real +998 number (typing a number manually is not allowed; send /cancel to stop).',
        Markup.keyboard([[Markup.button.contactRequest('📱 Share Phone Number')]])
          .oneTime()
          .resize()
      );
    }

    if (state.step === 'AWAITING_STUDENT_ID') {
      const normalizedId = normalizeStudentId(text);
      if (!normalizedId || normalizedId.length < 3) {
        return ctx.reply(
          '⚠️ Please enter a valid Student ID (for example: U12345 or AD12345), or send /cancel.'
        );
      }
      regStates.set(userId, { step: 'AWAITING_FULL_NAME', studentId: normalizedId });
      return ctx.reply(
        `Got Student ID: ${normalizedId}\n\n` +
          `Step 3/3 — Full Name:\n` +
          `Please enter your Surname and First Name (for example: Aliev Jasur).\n` +
          `(Send /cancel anytime to stop.)`
      );
    }

    if (state.step === 'AWAITING_FULL_NAME') {
      const check = verifyStudent(studentsData, state.studentId, text);

      if (!check.ok) {
        regStates.delete(userId);
        if (check.reason === 'NAME_TOO_SHORT') {
          return ctx.reply(
            '❌ Please enter both your surname and first name (at least 2 words).\n' +
              'Send /verify to try again.'
          );
        }
        // Generic rejection: never leak whether the ID exists or the student's real name
        return ctx.reply(
          '❌ Verification failed. Your Student ID and Full Name did not match our official student list.\n' +
            'Please check for spelling mistakes and send /verify to try again.'
        );
      }

      // Enforce 1 Student ID per Telegram account
      const claimedBy = await storage.findUserByStudentId(check.student.student_id);
      if (claimedBy && claimedBy.id !== userId) {
        regStates.delete(userId);
        return ctx.reply(
          '🚫 This Student ID is already linked to another Telegram account.\n' +
            'If you lost access to your previous account, please contact an administrator to unlink it.'
        );
      }

      await storage.upsertUser(
        ctx.from,
        {
          verified: true,
          student_id: check.student.student_id,
          verified_full_name: check.student.full_name,
          student_group: check.student.group || '',
          student_faculty: check.student.faculty || '',
          verified_at: now().toISOString()
        },
        now()
      );
      regStates.delete(userId);

      const groupLine = check.student.group ? `Group: ${check.student.group}\n` : '';
      const facultyLine = check.student.faculty ? `Faculty: ${check.student.faculty}\n` : '';

      return ctx.reply(
        `✅ Verification successful!\n\n` +
          `Welcome, ${check.student.full_name}!\n` +
          `Student ID: ${check.student.student_id}\n` +
          groupLine +
          facultyLine +
          `\nYou can now run /quiz to start practicing (up to ${config.dailyLimit} questions/day).`,
        Markup.removeKeyboard()
      );
    }
  });

  // Global error handler
  bot.catch((err, ctx) => {
    console.error(`Bot error for update ${ctx && ctx.updateType ? ctx.updateType : 'unknown'}:`, err);
  });

  return {
    bot,
    config,
    storage,
    studentsData,
    questionPool,
    sessionManager,
    examManager,
    webApp,
    regStates,
    isAdmin
  };
}

/**
 * Async production bootstrap:
 * - When SUPABASE_URL is set, loads locked questions (`roi_chem_questions`),
 *   locked student roster (`ttpu_roster`), and persists users/progress in Supabase
 *   (`roi_bot_users`, `roi_bot_progress`) using SUPABASE_SECRET_KEY.
 * - Otherwise falls back to local JSON/JS files for offline development.
 */
async function bootstrapBot(options = {}) {
  const config = loadConfig(options.config || options);

  if (options.supabaseClient || config.supabaseUrl) {
    if (!options.supabaseClient && !config.supabaseSecretKey) {
      throw new Error(
        'SUPABASE_URL is configured, but SUPABASE_SECRET_KEY (or SUPABASE_SERVICE_ROLE_KEY) is missing. ' +
          'Set your locked Supabase secret key in environment variables.'
      );
    }

    const supabase =
      options.supabaseClient ||
      createSupabaseClient({
        url: config.supabaseUrl,
        secretKey: config.supabaseSecretKey
      });

    const [questionPool, studentsData] = await Promise.all([
      options.questionPool || loadQuestionsFromSupabase(supabase, config.supabaseQuestionsTable),
      options.studentsData || loadStudentsFromSupabase(supabase, config.supabaseRosterTable)
    ]);

    const storage =
      options.storage ||
      createSupabaseStorage({
        supabase,
        timeZone: config.resetTimezone
      });

    return createBot({
      ...options,
      config,
      questionPool,
      studentsData,
      storage
    });
  }

  return createBot({ ...options, config });
}

if (require.main === module) {
  bootstrapBot()
    .then(({ bot, config, storage, studentsData, questionPool, webApp }) => {
      const backend = storage.backend === 'supabase' ? 'supabase' : 'local-file';
      webApp.server.listen(config.port, '0.0.0.0', () => {
        console.log(
          `Exam Mini App server listening on port ${config.port} (url: ${config.webAppUrl || 'not set'}).`
        );
      });

      bot
        .launch(() => {
          console.log(
            `Student Chemistry Bot running [backend: ${backend}] (${studentsData.total_students} authorized students, ${questionPool.length} questions, daily limit ${config.dailyLimit}, exam ${config.examDurationMinutes}m, tz ${config.resetTimezone}).`
          );
        })
        .catch((err) => {
          console.error('Failed to launch bot:', err);
          process.exit(1);
        });

      const shutdown = (sig) => {
        try {
          webApp.server.close();
        } catch (_) {
          // ignore
        }
        bot.stop(sig);
      };
      process.once('SIGINT', () => shutdown('SIGINT'));
      process.once('SIGTERM', () => shutdown('SIGTERM'));
    })
    .catch((err) => {
      console.error('Failed to initialize bot:', err.message || err);
      process.exit(1);
    });
}

module.exports = {
  createBot,
  bootstrapBot,
  loadConfig,
  normalizeWebAppUrl,
  parseAdminIds,
  parseAdminUsernames
};
