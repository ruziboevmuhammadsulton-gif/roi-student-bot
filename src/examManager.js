'use strict';

const crypto = require('crypto');
const { shuffleFisherYates } = require('./quiz');
const { DEFAULT_RESET_HOUR, formatResetHour } = require('./storage');

const DEFAULT_EXAM_DURATION_SECONDS = 45 * 60; // 45 minutes

function normalizeAnswerMap(rawAnswers, questions) {
  const clean = {};
  if (!rawAnswers || typeof rawAnswers !== 'object') return clean;

  for (let i = 0; i < questions.length; i += 1) {
    const rawVal = rawAnswers[i] !== undefined ? rawAnswers[i] : rawAnswers[String(i)];
    if (rawVal === null || rawVal === undefined || rawVal === '') continue;
    const parsed = Number.parseInt(rawVal, 10);
    if (
      Number.isInteger(parsed) &&
      parsed >= 0 &&
      questions[i] &&
      Array.isArray(questions[i].options) &&
      parsed < questions[i].options.length
    ) {
      clean[i] = parsed;
    }
  }
  return clean;
}

function serializeExamForClient(exam, nowDate = new Date()) {
  if (!exam) return null;
  const nowMs = nowDate.getTime();
  const remainingSeconds = Math.max(0, Math.ceil((exam.expiresAtMs - nowMs) / 1000));

  return {
    examId: exam.examId,
    examDayKey: exam.examDayKey || null,
    status: exam.status,
    startedAt: new Date(exam.startedAtMs).toISOString(),
    expiresAt: new Date(exam.expiresAtMs).toISOString(),
    durationSeconds: exam.durationSeconds,
    remainingSeconds,
    totalQuestions: exam.questions.length,
    draftAnswers: { ...exam.draftAnswers },
    // CRITICAL: Never expose correctOffset to the client while exam is active
    questions: exam.questions.map((q, idx) => ({
      index: idx,
      id: q.id,
      text: q.text,
      options: q.options.map((opt, optIdx) => ({
        index: optIdx,
        label: String(opt.label || '').toUpperCase(),
        text: opt.text
      }))
    }))
  };
}

function formatFinishReasonLabel(reason) {
  if (reason === 'left_app') return 'Auto-finished (left exam app)';
  if (reason === 'timeout') return 'Auto-finished (45:00 time expired)';
  return 'Submitted';
}

function formatTelegramExamSummary(
  result,
  updatedUser,
  { dailyLimit = 10, resetTimezone = 'Asia/Tashkent', resetHour = DEFAULT_RESET_HOUR } = {}
) {
  const remaining =
    updatedUser && updatedUser.is_allowed
      ? 'Unlimited (Admin)'
      : `${Math.max(0, dailyLimit - ((updatedUser && updatedUser.questions_today) || 0))}/${dailyLimit}`;

  let praise = 'Keep practicing! 📚';
  if (result.percentage === 100) praise = 'Excellent work! 🌟';
  else if (result.percentage >= 70) praise = 'Good job! 👍';

  const mins = Math.floor(result.elapsedSeconds / 60);
  const secs = result.elapsedSeconds % 60;
  const durationLabel = `${mins}m ${String(secs).padStart(2, '0')}s`;
  const resetLabel = formatResetHour(resetHour);

  const lines = [
    `📝 Chemistry Exam Finished!`,
    `Status: ${formatFinishReasonLabel(result.reason)}`,
    `Score: ${result.score}/${result.total} (${result.percentage}%) — ${praise}`,
    `Answered: ${result.answeredCount}/${result.total} | Time: ${durationLabel}`,
    `Next daily questions at: ${resetLabel} (${resetTimezone}) | Remaining today: ${remaining}`,
    '',
    '📋 Answer Key Review:'
  ];

  for (const item of result.review) {
    const qNum = item.index + 1;
    const correctPart = `${item.correctLabel}) ${item.correctText}`;
    let row;
    if (item.isCorrect) {
      row = `${qNum}. ✅ Correct — ${correctPart}`;
    } else if (item.selectedLabel) {
      row = `${qNum}. ❌ Your answer: ${item.selectedLabel}) ${item.selectedText}\n    ✅ Correct: ${correctPart}`;
    } else {
      row = `${qNum}. ⏭ Unanswered\n    ✅ Correct: ${correctPart}`;
    }

    // Keep comfortably below Telegram's 4096-char message limit
    if (lines.join('\n').length + row.length + 120 > 3900) {
      lines.push('... (open the exam summary in the Mini App for any remaining questions)');
      break;
    }
    lines.push(row);
  }

  lines.push('', 'Type /quiz to take another exam or /profile to view your stats.');
  return lines.join('\n');
}

/**
 * Server-side 45-minute timed exam manager.
 * Keeps all answer keys strictly on the server until submission/timeout/leave.
 */
function createExamManager({
  questionPool,
  dailyDeck = null,
  dailyLimit = 10,
  durationSeconds = DEFAULT_EXAM_DURATION_SECONDS,
  rng = Math.random,
  idGenerator = null
}) {
  const activeByUser = new Map();
  const examsById = new Map();
  const latestResultByUser = new Map();

  function generateExamId() {
    if (typeof idGenerator === 'function') return String(idGenerator());
    return `ex_${crypto.randomBytes(6).toString('hex')}`;
  }

  function getActiveExam(userId) {
    const exam = activeByUser.get(Number(userId)) || null;
    if (!exam || exam.status !== 'active') return null;
    return exam;
  }

  function isExpired(exam, nowDate = new Date()) {
    return Boolean(exam && exam.status === 'active' && nowDate.getTime() >= exam.expiresAtMs);
  }

  function startExam(userId, count = dailyLimit, nowDate = new Date()) {
    const uid = Number(userId);
    const existing = getActiveExam(uid);
    if (existing && !isExpired(existing, nowDate)) {
      return { exam: existing, resumed: true };
    }

    const safeCount = Math.max(0, Math.min(count, dailyLimit, questionPool.length));
    if (safeCount === 0) return { exam: null, resumed: false };

    let selectedQuestions;
    let examDayKey = null;
    let cycleNumber = null;

    if (dailyDeck && typeof dailyDeck.getDailyQuestions === 'function') {
      const daily = dailyDeck.getDailyQuestions(nowDate, safeCount);
      selectedQuestions = daily.questions;
      examDayKey = daily.examDayKey;
      cycleNumber = daily.cycleNumber;
    } else {
      selectedQuestions = shuffleFisherYates(questionPool, rng).slice(0, safeCount);
    }

    if (!selectedQuestions || selectedQuestions.length === 0) {
      return { exam: null, resumed: false };
    }

    const startedAtMs = nowDate.getTime();
    const expiresAtMs = startedAtMs + durationSeconds * 1000;

    const exam = {
      examId: generateExamId(),
      examDayKey,
      cycleNumber,
      userId: uid,
      status: 'active',
      startedAtMs,
      expiresAtMs,
      durationSeconds,
      questions: selectedQuestions,
      draftAnswers: {},
      finishedAtMs: null,
      result: null
    };

    activeByUser.set(uid, exam);
    examsById.set(exam.examId, exam);
    return { exam, resumed: false };
  }

  function saveDraftAnswers(userId, examId, rawAnswers, nowDate = new Date()) {
    const uid = Number(userId);
    const exam = examsById.get(String(examId || ''));
    if (!exam || exam.userId !== uid) {
      return { ok: false, reason: 'EXAM_NOT_FOUND' };
    }
    if (exam.status !== 'active') {
      return { ok: false, reason: 'ALREADY_FINISHED', result: exam.result };
    }

    const cleaned = normalizeAnswerMap(rawAnswers, exam.questions);
    exam.draftAnswers = { ...exam.draftAnswers, ...cleaned };

    if (isExpired(exam, nowDate)) {
      return { ok: false, reason: 'EXPIRED', exam };
    }

    return {
      ok: true,
      savedCount: Object.keys(exam.draftAnswers).length,
      remainingSeconds: Math.max(0, Math.ceil((exam.expiresAtMs - nowDate.getTime()) / 1000))
    };
  }

  function finalizeExam(userId, examId, rawAnswers = null, rawReason = 'manual', nowDate = new Date()) {
    const uid = Number(userId);
    let exam = examId ? examsById.get(String(examId)) : activeByUser.get(uid);
    if (!exam || exam.userId !== uid) {
      return { ok: false, reason: 'EXAM_NOT_FOUND' };
    }

    // Idempotent: duplicate submit (e.g. visibilitychange + pagehide) returns existing graded result
    if (exam.status === 'finished') {
      return { ok: true, alreadySubmitted: true, result: exam.result, progressItems: [] };
    }

    const mergedAnswers = {
      ...exam.draftAnswers,
      ...normalizeAnswerMap(rawAnswers, exam.questions)
    };

    const nowMs = nowDate.getTime();
    let reason = ['manual', 'timeout', 'left_app'].includes(rawReason) ? rawReason : 'manual';
    if (reason === 'manual' && nowMs >= exam.expiresAtMs) {
      reason = 'timeout';
    }

    const elapsedSeconds = Math.max(
      0,
      Math.min(exam.durationSeconds, Math.round((nowMs - exam.startedAtMs) / 1000))
    );

    let score = 0;
    let answeredCount = 0;
    let wrongCount = 0;
    let unansweredCount = 0;
    const review = [];
    const progressItems = [];

    exam.questions.forEach((q, idx) => {
      const selectedOffset = mergedAnswers[idx] !== undefined ? mergedAnswers[idx] : null;
      const selectedOption = selectedOffset !== null ? q.options[selectedOffset] : null;
      const correctOption = q.options[q.correctOffset] || { label: '?', text: '' };
      const isCorrect = selectedOffset !== null && selectedOffset === q.correctOffset;

      if (selectedOffset === null) {
        unansweredCount += 1;
      } else {
        answeredCount += 1;
        if (isCorrect) score += 1;
        else wrongCount += 1;
      }

      review.push({
        index: idx,
        id: q.id,
        text: q.text,
        options: q.options.map((opt, optIdx) => ({
          index: optIdx,
          label: String(opt.label || '').toUpperCase(),
          text: opt.text
        })),
        selectedOffset,
        selectedLabel: selectedOption ? String(selectedOption.label || '').toUpperCase() : null,
        selectedText: selectedOption ? selectedOption.text : null,
        correctOffset: q.correctOffset,
        correctLabel: String(correctOption.label || '').toUpperCase(),
        correctText: correctOption.text,
        isCorrect
      });

      progressItems.push({
        questionId: q.id,
        isCorrect
      });
    });

    const total = exam.questions.length;
    const percentage = total > 0 ? Math.round((score / total) * 100) : 0;

    const result = {
      examId: exam.examId,
      examDayKey: exam.examDayKey,
      cycleNumber: exam.cycleNumber,
      reason,
      reasonLabel: formatFinishReasonLabel(reason),
      startedAt: new Date(exam.startedAtMs).toISOString(),
      finishedAt: nowDate.toISOString(),
      elapsedSeconds,
      durationSeconds: exam.durationSeconds,
      score,
      total,
      answeredCount,
      wrongCount,
      unansweredCount,
      percentage,
      review
    };

    exam.status = 'finished';
    exam.finishedAtMs = nowMs;
    exam.draftAnswers = mergedAnswers;
    exam.result = result;

    if (activeByUser.get(uid) === exam) {
      activeByUser.delete(uid);
    }
    latestResultByUser.set(uid, result);

    return {
      ok: true,
      alreadySubmitted: false,
      result,
      progressItems
    };
  }

  function getLatestResult(userId) {
    return latestResultByUser.get(Number(userId)) || null;
  }

  return {
    durationSeconds,
    getActiveExam,
    isExpired,
    startExam,
    saveDraftAnswers,
    finalizeExam,
    getLatestResult
  };
}

module.exports = {
  DEFAULT_EXAM_DURATION_SECONDS,
  normalizeAnswerMap,
  serializeExamForClient,
  formatFinishReasonLabel,
  formatTelegramExamSummary,
  createExamManager
};
