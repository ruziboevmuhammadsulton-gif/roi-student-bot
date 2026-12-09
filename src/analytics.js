'use strict';

const { DEFAULT_TIMEZONE, DEFAULT_RESET_HOUR, getDateInTimezone } = require('./storage');
const { normalizeStudentId, normalizeNameTokens } = require('./verifier');

const DEFAULT_PAGE_SIZE = 15;

function round1(value) {
  return Math.round(value * 10) / 10;
}

function formatPct(value) {
  if (value === null || value === undefined || Number.isNaN(value)) return 'N/A';
  return `${round1(value).toFixed(1)}%`;
}

function formatNum(value) {
  if (value === null || value === undefined || Number.isNaN(value)) return '0';
  return Number.isInteger(value) ? String(value) : round1(value).toFixed(1);
}

function getDisplayName(user) {
  if (user.verified_full_name) return user.verified_full_name;
  const tgName = [user.first_name, user.last_name].filter(Boolean).join(' ').trim();
  if (tgName) return tgName;
  if (user.username) return `@${user.username}`;
  return `User ${user.id}`;
}

function computeMedian(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Enrich and rank users with computed accuracy & today's activity.
 * Sort order:
 *  1. Higher total_correct
 *  2. Higher accuracy %
 *  3. Higher total_solved
 *  4. Verified students before unverified
 *  5. Earlier join date / Telegram ID
 */
function buildUserMetrics(users, today) {
  const enriched = (users || []).map((u) => {
    const totalSolved = Math.max(0, Number(u.total_solved || 0));
    const totalCorrect = Math.max(0, Math.min(totalSolved, Number(u.total_correct || 0)));
    const totalWrong = Math.max(0, totalSolved - totalCorrect);
    const accuracy = totalSolved > 0 ? (totalCorrect / totalSolved) * 100 : null;
    const questionsToday = u.last_quiz_date === today ? Math.max(0, Number(u.questions_today || 0)) : 0;

    return {
      ...u,
      displayName: getDisplayName(u),
      totalSolved,
      totalCorrect,
      totalWrong,
      accuracy,
      questionsToday,
      isActiveToday: questionsToday > 0
    };
  });

  enriched.sort((a, b) => {
    if (b.totalCorrect !== a.totalCorrect) return b.totalCorrect - a.totalCorrect;
    const aAcc = a.accuracy === null ? -1 : a.accuracy;
    const bAcc = b.accuracy === null ? -1 : b.accuracy;
    if (bAcc !== aAcc) return bAcc - aAcc;
    if (b.totalSolved !== a.totalSolved) return b.totalSolved - a.totalSolved;
    if (Boolean(b.verified) !== Boolean(a.verified)) return b.verified ? 1 : -1;
    return Number(a.id) - Number(b.id);
  });

  return enriched;
}

/**
 * Compute overall cohort statistics & averages across all bot users.
 */
function computeDetailedStats(
  users,
  { now = new Date(), timeZone = DEFAULT_TIMEZONE, resetHour = DEFAULT_RESET_HOUR, rosterTotal = 0 } = {}
) {
  const today = getDateInTimezone(now, timeZone, resetHour);
  const ranked = buildUserMetrics(users, today);

  const totalUsers = ranked.length;
  const verifiedUsers = ranked.filter((u) => u.verified === true).length;
  const unverifiedUsers = totalUsers - verifiedUsers;
  const activeTodayUsers = ranked.filter((u) => u.isActiveToday);
  const activeToday = activeTodayUsers.length;
  const questionsAnsweredToday = activeTodayUsers.reduce((sum, u) => sum + u.questionsToday, 0);

  const quizTakers = ranked.filter((u) => u.totalSolved > 0);
  const totalSolved = quizTakers.reduce((sum, u) => sum + u.totalSolved, 0);
  const totalCorrect = quizTakers.reduce((sum, u) => sum + u.totalCorrect, 0);
  const totalWrong = totalSolved - totalCorrect;

  const overallAccuracy = totalSolved > 0 ? (totalCorrect / totalSolved) * 100 : null;
  const avgSolvedPerActive = quizTakers.length > 0 ? totalSolved / quizTakers.length : 0;
  const avgCorrectPerActive = quizTakers.length > 0 ? totalCorrect / quizTakers.length : 0;

  const studentAccuracies = quizTakers.map((u) => u.accuracy);
  const meanStudentAccuracy =
    studentAccuracies.length > 0
      ? studentAccuracies.reduce((sum, x) => sum + x, 0) / studentAccuracies.length
      : null;
  const medianStudentAccuracy = computeMedian(studentAccuracies);
  const highestAccuracy = studentAccuracies.length > 0 ? Math.max(...studentAccuracies) : null;
  const lowestAccuracy = studentAccuracies.length > 0 ? Math.min(...studentAccuracies) : null;

  return {
    today,
    timeZone,
    rosterTotal,
    totalUsers,
    verifiedUsers,
    unverifiedUsers,
    activeToday,
    questionsAnsweredToday,
    quizTakersCount: quizTakers.length,
    totalSolved,
    totalCorrect,
    totalWrong,
    overallAccuracy,
    avgSolvedPerActive,
    avgCorrectPerActive,
    meanStudentAccuracy,
    medianStudentAccuracy,
    highestAccuracy,
    lowestAccuracy,
    ranked,
    activeTodayUsers,
    topPerformers: quizTakers.slice(0, 5)
  };
}

function formatStatsMessage(stats) {
  const lines = [
    `📊 Confidential Admin Statistics (${stats.today} ${stats.timeZone})`,
    '',
    '👥 Users:',
    `• Authorized Students in Roster: ${stats.rosterTotal}`,
    `• Total Bot Users: ${stats.totalUsers} (Verified: ${stats.verifiedUsers}, Unverified: ${stats.unverifiedUsers})`,
    `• Students Who Solved ≥1 Q: ${stats.quizTakersCount}`,
    `• Active Today: ${stats.activeToday} (${stats.questionsAnsweredToday} answers today)`,
    '',
    '🎯 Performance & Averages:',
    `• Total Answered: ${stats.totalSolved} (✅ ${stats.totalCorrect} correct | ❌ ${stats.totalWrong} wrong)`,
    `• Overall Accuracy: ${formatPct(stats.overallAccuracy)}`,
    `• Avg Solved / Active Student: ${formatNum(stats.avgSolvedPerActive)}`,
    `• Avg Correct / Active Student: ${formatNum(stats.avgCorrectPerActive)}`,
    `• Mean Student Accuracy: ${formatPct(stats.meanStudentAccuracy)}`,
    `• Median Student Accuracy: ${formatPct(stats.medianStudentAccuracy)}`
  ];

  if (stats.quizTakersCount > 0) {
    lines.push(
      `• Accuracy Range: ${formatPct(stats.lowestAccuracy)} – ${formatPct(stats.highestAccuracy)}`
    );
  }

  if (stats.topPerformers.length > 0) {
    lines.push('', '🏆 Top Performers:');
    stats.topPerformers.forEach((u, idx) => {
      const idTag = u.student_id ? ` [${u.student_id}]` : '';
      const groupTag = u.student_group ? ` (${u.student_group})` : '';
      lines.push(
        `${idx + 1}. ${u.displayName}${idTag}${groupTag} — ${u.totalCorrect}/${u.totalSolved} (${formatPct(u.accuracy)})`
      );
    });
  }

  lines.push(
    '',
    'Commands: /info <id|@user|phone|name> · /students · /today · /group <code> · /export_stats · /admin'
  );

  return lines.join('\n');
}

function formatStudentsPage(stats, { page = 1, pageSize = DEFAULT_PAGE_SIZE, dailyLimit = 10 } = {}) {
  const total = stats.ranked.length;
  if (total === 0) {
    return '👥 No users have started the bot yet.';
  }

  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(Math.max(1, Number.parseInt(page, 10) || 1), totalPages);
  const start = (safePage - 1) * pageSize;
  const slice = stats.ranked.slice(start, start + pageSize);

  const lines = [
    `👥 Bot Users & Scores — Page ${safePage}/${totalPages} (Total: ${total})`,
    `Avg: ${formatNum(stats.avgCorrectPerActive)}/${formatNum(stats.avgSolvedPerActive)} correct | Overall: ${formatPct(stats.overallAccuracy)}`,
    ''
  ];

  slice.forEach((u, idx) => {
    const rank = start + idx + 1;
    const statusIcon = u.verified ? '✅' : '⏳';
    const idPart = u.student_id ? ` [${u.student_id}]` : ' [Unverified]';
    const groupPart = u.student_group ? ` • ${u.student_group}` : '';
    const handlePart = u.username ? ` (@${u.username})` : ` (ID:${u.id})`;
    const scorePart =
      u.totalSolved > 0
        ? `${u.totalCorrect}/${u.totalSolved} (${formatPct(u.accuracy)})`
        : '0/0 (N/A)';
    lines.push(
      `${rank}. ${statusIcon} ${u.displayName}${idPart}${groupPart}${handlePart}\n` +
        `   Score: ${scorePart} | Today: ${u.questionsToday}/${dailyLimit}`
    );
  });

  if (totalPages > 1) {
    const nextHint = safePage < totalPages ? `Send /students ${safePage + 1} for next page.` : '';
    lines.push('', nextHint || `Use /students <1-${totalPages}> to switch pages.`);
  }
  lines.push('Tip: /info <student_id | @username | phone | name> for full details, /export_stats for CSV.');

  return lines.join('\n');
}

function formatTodayMessage(stats, { dailyLimit = 10 } = {}) {
  const active = [...stats.activeTodayUsers].sort((a, b) => {
    if (b.questionsToday !== a.questionsToday) return b.questionsToday - a.questionsToday;
    return b.totalCorrect - a.totalCorrect;
  });

  if (active.length === 0) {
    return `📅 Activity Today (${stats.today} ${stats.timeZone})\n\nNo students have answered quiz questions today yet.`;
  }

  const avgToday = stats.questionsAnsweredToday / active.length;
  const lines = [
    `📅 Active Students Today (${stats.today} ${stats.timeZone})`,
    `Active: ${active.length} | Total Answers Today: ${stats.questionsAnsweredToday} | Avg Today: ${formatNum(avgToday)} Qs/student`,
    ''
  ];

  active.slice(0, 30).forEach((u, idx) => {
    const idPart = u.student_id ? ` [${u.student_id}]` : '';
    const handlePart = u.username ? ` (@${u.username})` : '';
    lines.push(
      `${idx + 1}. ${u.displayName}${idPart}${handlePart} — Today: ${u.questionsToday}/${dailyLimit} | Total: ${u.totalCorrect}/${u.totalSolved} (${formatPct(u.accuracy)})`
    );
  });

  if (active.length > 30) {
    lines.push('', `...and ${active.length - 30} more. Use /export_stats for the full CSV.`);
  }

  return lines.join('\n');
}

function digitsOnly(raw) {
  return String(raw || '').replace(/\D+/g, '');
}

function normalizedNameString(raw) {
  return normalizeNameTokens(raw).join(' ');
}

/**
 * Find a bot user by Telegram ID, Student ID, @username, phone number (or last 4+ digits),
 * or Latin/Cyrillic name match.
 */
function findUserByQuery(rankedUsers, rawQuery) {
  const query = String(rawQuery || '').trim();
  if (!query) return { match: null, matches: [] };

  const cleanedHandle = query.replace(/^@+/, '').toLowerCase();
  const normId = normalizeStudentId(query);
  const queryDigits = digitsOnly(query);

  // 1. Exact numeric Telegram ID
  if (/^\d+$/.test(query)) {
    const byTgId = rankedUsers.find((u) => String(u.id) === query);
    if (byTgId) return { match: byTgId, matches: [byTgId] };
  }

  // 2. Exact Student ID
  const byStudentId = rankedUsers.find(
    (u) => u.student_id && normalizeStudentId(u.student_id) === normId
  );
  if (byStudentId) return { match: byStudentId, matches: [byStudentId] };

  // 3. Exact Telegram username
  const byUsername = rankedUsers.find(
    (u) => u.username && u.username.toLowerCase() === cleanedHandle
  );
  if (byUsername) return { match: byUsername, matches: [byUsername] };

  // 4. Phone number match (exact digits or suffix match with >= 4 digits)
  if (queryDigits.length >= 4 && /^[\d+\s\-()]+$/.test(query)) {
    const byPhone = rankedUsers.filter((u) => {
      const pDigits = digitsOnly(u.phone_number);
      if (!pDigits) return false;
      return pDigits === queryDigits || pDigits.endsWith(queryDigits);
    });
    if (byPhone.length === 1) return { match: byPhone[0], matches: byPhone };
    if (byPhone.length > 1) return { match: null, matches: byPhone.slice(0, 15) };
  }

  // 5. Case-insensitive + Cyrillic/Latin-normalized name or username substring
  const needle = query.toLowerCase();
  const normQuery = normalizedNameString(query);
  const normQueryTokens = normalizeNameTokens(query);

  const byName = rankedUsers.filter((u) => {
    if (u.displayName.toLowerCase().includes(needle)) return true;
    if (u.username && u.username.toLowerCase().includes(cleanedHandle)) return true;
    if (normQuery) {
      const normDisp = normalizedNameString(u.displayName);
      if (normDisp.includes(normQuery)) return true;
      if (normQueryTokens.length > 0) {
        const dispTokens = normalizeNameTokens(u.displayName);
        if (normQueryTokens.every((qt) => dispTokens.some((dt) => dt.includes(qt)))) {
          return true;
        }
      }
    }
    return false;
  });

  if (byName.length === 1) return { match: byName[0], matches: byName };
  return { match: null, matches: byName.slice(0, 15) };
}

/**
 * Search the official authorized roster (e.g., all 2,367 TTPU students) by Student ID or name
 * so the admin can also look up students who have not started/verified the bot yet.
 */
function findRosterStudentsByQuery(studentsData, rawQuery) {
  const query = String(rawQuery || '').trim();
  if (!query || !studentsData) return { match: null, matches: [] };

  const students = Array.isArray(studentsData.students) ? studentsData.students : [];
  const normId = normalizeStudentId(query);

  // 1. Exact Student ID lookup
  if (studentsData.byId && studentsData.byId.has(normId)) {
    const found = studentsData.byId.get(normId);
    return { match: found, matches: [found] };
  }
  const byIdExact = students.find((s) => normalizeStudentId(s.student_id) === normId);
  if (byIdExact) return { match: byIdExact, matches: [byIdExact] };

  // 2. Normalized name token / substring lookup (supports Latin & Cyrillic)
  const normQuery = normalizedNameString(query);
  const normQueryTokens = normalizeNameTokens(query);
  if (!normQuery || normQuery.length < 2) return { match: null, matches: [] };

  const matches = students.filter((s) => {
    const fullNorm = normalizedNameString(s.full_name);
    if (fullNorm.includes(normQuery)) return true;
    if (normQueryTokens.length > 0) {
      const sTokens = normalizeNameTokens(s.full_name);
      return normQueryTokens.every((qt) => sTokens.some((st) => st.includes(qt)));
    }
    return false;
  });

  if (matches.length === 1) return { match: matches[0], matches };
  return { match: null, matches: matches.slice(0, 15) };
}

function formatRosterStudentMessage(student) {
  const lines = [
    '🔎 Confidential Roster Lookup',
    '',
    `Name: ${student.full_name}`,
    `Student ID: ${student.student_id}`,
    `Bot Status: ⏳ Has not verified/used the bot yet`
  ];
  if (student.group) lines.push(`Group: ${student.group}`);
  if (student.faculty) lines.push(`Faculty: ${student.faculty}`);
  if (student.year) lines.push(`Study Year: ${student.year}`);
  lines.push('', 'No Telegram account or quiz attempts are linked to this Student ID yet.');
  return lines.join('\n');
}

function formatGroupReport(stats, studentsData, rawGroup, { dailyLimit = 10 } = {}) {
  const needle = String(rawGroup || '').trim().toUpperCase().replace(/\s+/g, '');
  if (!needle) {
    return '⚠️ Usage: /group <group_code> (example: /group SE-26 or /group ME-25)';
  }

  const normalizeGroup = (g) => String(g || '').trim().toUpperCase().replace(/\s+/g, '');
  const rosterStudents = (studentsData && Array.isArray(studentsData.students)
    ? studentsData.students
    : []
  ).filter((s) => {
    const g = normalizeGroup(s.group);
    return g === needle || g.includes(needle);
  });

  const groupBotUsers = stats.ranked.filter((u) => {
    const g = normalizeGroup(u.student_group);
    return g === needle || g.includes(needle);
  });

  if (rosterStudents.length === 0 && groupBotUsers.length === 0) {
    return `❌ No students found in group matching: ${rawGroup}`;
  }

  const verifiedCount = groupBotUsers.filter((u) => u.verified).length;
  const activeTakers = groupBotUsers.filter((u) => u.totalSolved > 0);
  const activeToday = groupBotUsers.filter((u) => u.isActiveToday).length;
  const totalSolved = activeTakers.reduce((sum, u) => sum + u.totalSolved, 0);
  const totalCorrect = activeTakers.reduce((sum, u) => sum + u.totalCorrect, 0);
  const groupAcc = totalSolved > 0 ? (totalCorrect / totalSolved) * 100 : null;
  const avgSolved = activeTakers.length > 0 ? totalSolved / activeTakers.length : 0;
  const avgCorrect = activeTakers.length > 0 ? totalCorrect / activeTakers.length : 0;
  const adoption =
    rosterStudents.length > 0 ? `${round1((verifiedCount / rosterStudents.length) * 100).toFixed(1)}%` : 'N/A';

  const lines = [
    `🏫 Confidential Group Report: ${rawGroup.trim().toUpperCase()}`,
    '',
    `• Students in Roster: ${rosterStudents.length}`,
    `• Verified in Bot: ${verifiedCount} (${adoption})`,
    `• Solved ≥1 Question: ${activeTakers.length} | Active Today: ${activeToday}`,
    `• Group Total: ${totalCorrect}/${totalSolved} correct (${formatPct(groupAcc)})`,
    `• Avg / Active Student: ${formatNum(avgCorrect)} correct / ${formatNum(avgSolved)} solved`
  ];

  if (groupBotUsers.length > 0) {
    lines.push('', '👥 Bot Users in This Group:');
    groupBotUsers.slice(0, 25).forEach((u, idx) => {
      const idTag = u.student_id ? ` [${u.student_id}]` : '';
      const handleTag = u.username ? ` (@${u.username})` : '';
      lines.push(
        `${idx + 1}. ${u.displayName}${idTag}${handleTag} — ${u.totalCorrect}/${u.totalSolved} (${formatPct(u.accuracy)}) | Today: ${u.questionsToday}/${dailyLimit}`
      );
    });
    if (groupBotUsers.length > 25) {
      lines.push(`...and ${groupBotUsers.length - 25} more.`);
    }
  } else {
    lines.push('', 'No students from this group have joined the bot yet.');
  }

  return lines.join('\n');
}

function summarizeRecentProgress(progressText, limit = 10) {
  if (!progressText) return null;
  const rows = progressText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (rows.length === 0) return null;

  const recent = rows.slice(-limit);
  let recentCorrect = 0;
  const symbols = recent.map((line) => {
    const ok = /Correct:\s*true$/i.test(line);
    if (ok) recentCorrect += 1;
    return ok ? '✅' : '❌';
  });

  return {
    totalLogged: rows.length,
    recentCount: recent.length,
    recentCorrect,
    streakBar: symbols.join('')
  };
}

function formatStudentDetailMessage(user, { dailyLimit = 10, today, progressText = null } = {}) {
  const lines = [
    `🔎 Confidential Student Report`,
    '',
    `Name: ${user.displayName}`,
    `Status: ${user.verified ? '✅ Verified Student' : '⏳ Unverified'}`,
    `Student ID: ${user.student_id || '—'}`
  ];

  if (user.student_group) lines.push(`Group: ${user.student_group}`);
  if (user.student_faculty) lines.push(`Faculty: ${user.student_faculty}`);
  lines.push(`Telegram: ${user.username ? `@${user.username}` : 'no username'} (ID: ${user.id})`);
  if (user.phone_number) lines.push(`Phone: ${user.phone_number}`);
  if (user.date_joined) lines.push(`Joined: ${String(user.date_joined).slice(0, 10)}`);
  if (user.verified_at) lines.push(`Verified: ${String(user.verified_at).slice(0, 10)}`);

  lines.push(
    '',
    '📈 Quiz Statistics:',
    `• Total Solved: ${user.totalSolved}`,
    `• Correct: ${user.totalCorrect} | Wrong: ${user.totalWrong}`,
    `• Accuracy: ${formatPct(user.accuracy)}`,
    `• Today (${today}): ${user.questionsToday}/${dailyLimit}${user.is_allowed ? ' (Admin bypass)' : ''}`,
    `• Last Quiz Date: ${user.last_quiz_date || 'Never'}`
  );

  const recent = summarizeRecentProgress(progressText, 10);
  if (recent) {
    lines.push(
      `• Last ${recent.recentCount} Answers (${recent.recentCorrect}/${recent.recentCount}): ${recent.streakBar}`
    );
  }

  lines.push('', `Raw log: /get_progress ${user.id}`);
  return lines.join('\n');
}

function escapeCsvCell(value) {
  if (value === null || value === undefined) return '';
  let str = String(value);
  // Neutralize spreadsheet formula injection while keeping phone numbers readable
  if (/^[=+\-@\t\r]/.test(str) && !/^\+\d[\d\s\-()]+$/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function buildStatsCsv(stats) {
  const headers = [
    'rank',
    'student_id',
    'full_name',
    'group',
    'faculty',
    'telegram_id',
    'username',
    'phone_number',
    'verified',
    'total_solved',
    'total_correct',
    'total_wrong',
    'accuracy_pct',
    'questions_today',
    'last_quiz_date',
    'date_joined'
  ];

  const rows = [headers.join(',')];
  stats.ranked.forEach((u, idx) => {
    const row = [
      idx + 1,
      u.student_id || '',
      u.displayName,
      u.student_group || '',
      u.student_faculty || '',
      u.id,
      u.username ? `@${u.username}` : '',
      u.phone_number || '',
      u.verified ? 'yes' : 'no',
      u.totalSolved,
      u.totalCorrect,
      u.totalWrong,
      u.accuracy === null ? '' : round1(u.accuracy).toFixed(1),
      u.questionsToday,
      u.last_quiz_date || '',
      u.date_joined || ''
    ];
    rows.push(row.map(escapeCsvCell).join(','));
  });

  // Add summary row at the bottom for quick spreadsheet visibility
  rows.push('');
  rows.push(
    [
      'SUMMARY',
      '',
      `Users: ${stats.totalUsers} (Verified: ${stats.verifiedUsers}, Active: ${stats.quizTakersCount})`,
      '',
      '',
      '',
      '',
      '',
      '',
      stats.totalSolved,
      stats.totalCorrect,
      stats.totalWrong,
      stats.overallAccuracy === null ? '' : round1(stats.overallAccuracy).toFixed(1),
      stats.questionsAnsweredToday,
      stats.today,
      `AvgCorrect=${formatNum(stats.avgCorrectPerActive)};AvgSolved=${formatNum(stats.avgSolvedPerActive)};MeanStudentAcc=${formatPct(stats.meanStudentAccuracy)}`
    ]
      .map(escapeCsvCell)
      .join(',')
  );

  return rows.join('\n') + '\n';
}

module.exports = {
  DEFAULT_PAGE_SIZE,
  formatPct,
  formatNum,
  computeMedian,
  buildUserMetrics,
  computeDetailedStats,
  formatStatsMessage,
  formatStudentsPage,
  formatTodayMessage,
  findUserByQuery,
  findRosterStudentsByQuery,
  formatRosterStudentMessage,
  formatGroupReport,
  summarizeRecentProgress,
  formatStudentDetailMessage,
  escapeCsvCell,
  buildStatsCsv
};
