'use strict';

const crypto = require('crypto');

const ANSWER_CALLBACK_REGEX = /^ans_([a-z0-9]+)_(\d+)_(\d+)$/;

/**
 * Unbiased Fisher-Yates shuffle returning a shallow-copied array.
 */
function shuffleFisherYates(array, rng = Math.random) {
  const copy = [...array];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

/**
 * Build scoped callback data so old session or old question buttons cannot be re-used.
 */
function buildAnswerCallbackData(sessionId, qIndex, optIndex) {
  return `ans_${sessionId}_${qIndex}_${optIndex}`;
}

/**
 * Parse scoped answer callback data.
 */
function parseAnswerCallbackData(data) {
  if (typeof data !== 'string') return null;
  const match = data.match(ANSWER_CALLBACK_REGEX);
  if (!match) return null;
  return {
    sessionId: match[1],
    qIndex: Number.parseInt(match[2], 10),
    optIndex: Number.parseInt(match[3], 10)
  };
}

/**
 * Create an in-memory quiz session manager.
 */
function createSessionManager({ questionPool, dailyLimit = 10, rng = Math.random, idGenerator = null }) {
  const sessions = new Map();

  function generateSessionId() {
    if (typeof idGenerator === 'function') return String(idGenerator());
    return crypto.randomBytes(4).toString('hex');
  }

  function startSession(userId, count = dailyLimit) {
    const safeCount = Math.max(0, Math.min(count, dailyLimit, questionPool.length));
    if (safeCount === 0) return null;

    const selectedQuestions = shuffleFisherYates(questionPool, rng).slice(0, safeCount);
    const session = {
      sessionId: generateSessionId(),
      questions: selectedQuestions,
      currentIndex: 0,
      score: 0,
      active: true,
      answeredIndices: new Set()
    };
    sessions.set(userId, session);
    return session;
  }

  function getSession(userId) {
    return sessions.get(userId) || null;
  }

  function clearSession(userId) {
    const s = sessions.get(userId);
    if (s) s.active = false;
    sessions.delete(userId);
  }

  function formatCurrentQuestion(session) {
    if (!session || !session.active || session.currentIndex >= session.questions.length) {
      return null;
    }
    const qIndex = session.currentIndex;
    const question = session.questions[qIndex];
    const total = session.questions.length;

    let text = `Question ${qIndex + 1}/${total}:\n\n${question.text}\n\n`;
    for (const opt of question.options) {
      text += `${opt.label}) ${opt.text}\n`;
    }

    const buttons = question.options.map((opt, optIdx) => ({
      label: opt.label.toUpperCase(),
      callbackData: buildAnswerCallbackData(session.sessionId, qIndex, optIdx)
    }));

    return { text, buttons, question, qIndex, total };
  }

  function submitAnswer(userId, { sessionId, qIndex, optIndex }) {
    const session = sessions.get(userId);
    if (!session || !session.active) {
      return { ok: false, reason: 'NO_ACTIVE_SESSION' };
    }
    if (session.sessionId !== sessionId) {
      return { ok: false, reason: 'STALE_SESSION' };
    }
    if (session.currentIndex !== qIndex || session.answeredIndices.has(qIndex)) {
      return { ok: false, reason: 'STALE_QUESTION' };
    }

    const question = session.questions[qIndex];
    if (!question || optIndex < 0 || optIndex >= question.options.length) {
      return { ok: false, reason: 'INVALID_OPTION' };
    }

    session.answeredIndices.add(qIndex);
    const isCorrect = optIndex === question.correctOffset;
    if (isCorrect) {
      session.score += 1;
    }

    const selectedOption = question.options[optIndex];
    const correctOption = question.options[question.correctOffset];
    session.currentIndex += 1;
    const finished = session.currentIndex >= session.questions.length;
    if (finished) {
      session.active = false;
    }

    return {
      ok: true,
      question,
      isCorrect,
      selectedOption,
      correctOption,
      finished,
      score: session.score,
      total: session.questions.length
    };
  }

  return {
    sessions,
    startSession,
    getSession,
    clearSession,
    formatCurrentQuestion,
    submitAnswer
  };
}

module.exports = {
  ANSWER_CALLBACK_REGEX,
  shuffleFisherYates,
  buildAnswerCallbackData,
  parseAnswerCallbackData,
  createSessionManager
};
