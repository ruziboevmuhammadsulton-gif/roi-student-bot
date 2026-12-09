'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { isValidUzbekPhoneNumber } = require('./verifier');
const { DEFAULT_RESET_HOUR, formatResetHour } = require('./storage');
const { serializeExamForClient, formatTelegramExamSummary } = require('./examManager');

const DEFAULT_HTML_PATH = path.join(__dirname, '..', 'public', 'exam.html');
const MAX_BODY_BYTES = 128 * 1024;
const DEFAULT_MAX_AUTH_AGE_SECONDS = 24 * 60 * 60;

/**
 * Cryptographically verify Telegram Mini App `initData` per official Telegram Bot API spec.
 * Returns { ok: true, user, authDate } or { ok: false, reason }.
 */
function verifyTelegramInitData(
  initData,
  botToken,
  { now = () => new Date(), maxAgeSeconds = DEFAULT_MAX_AUTH_AGE_SECONDS } = {}
) {
  if (!initData || typeof initData !== 'string' || !botToken) {
    return { ok: false, reason: 'MISSING_INIT_DATA' };
  }

  const params = new URLSearchParams(initData);
  const providedHash = params.get('hash');
  if (!providedHash || !/^[0-9a-f]{64}$/i.test(providedHash)) {
    return { ok: false, reason: 'INVALID_HASH_FORMAT' };
  }

  const pairs = [];
  for (const [key, value] of params.entries()) {
    if (key === 'hash') continue;
    pairs.push([key, value]);
  }
  pairs.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const dataCheckString = pairs.map(([k, v]) => `${k}=${v}`).join('\n');

  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const expectedHex = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');

  const providedBuf = Buffer.from(providedHash.toLowerCase(), 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
    return { ok: false, reason: 'HASH_MISMATCH' };
  }

  const authDateSec = Number.parseInt(params.get('auth_date') || '0', 10);
  const nowSec = Math.floor(now().getTime() / 1000);
  if (!Number.isFinite(authDateSec) || authDateSec <= 0) {
    return { ok: false, reason: 'MISSING_AUTH_DATE' };
  }
  if (maxAgeSeconds > 0 && nowSec - authDateSec > maxAgeSeconds) {
    return { ok: false, reason: 'AUTH_EXPIRED' };
  }

  const userRaw = params.get('user');
  if (!userRaw) {
    return { ok: false, reason: 'MISSING_USER' };
  }

  try {
    const user = JSON.parse(userRaw);
    if (!user || !user.id) {
      return { ok: false, reason: 'INVALID_USER' };
    }
    return { ok: true, user, authDate: authDateSec };
  } catch (_) {
    return { ok: false, reason: 'INVALID_USER_JSON' };
  }
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer'
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('BODY_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (_) {
        reject(new Error('INVALID_JSON'));
      }
    });
    req.on('error', reject);
  });
}

async function persistExamSubmission(storage, userId, progressItems, nowDate, opts = {}) {
  if (typeof storage.recordExamResults === 'function') {
    return storage.recordExamResults(userId, progressItems, nowDate, opts);
  }
  let updated = null;
  for (const item of progressItems) {
    updated = await storage.recordAnswer(userId, item.isCorrect, nowDate);
    await storage.logProgress(userId, item.questionId, item.isCorrect, nowDate);
  }
  return updated || (await storage.getUser(userId));
}

/**
 * Create the HTTP request handler / server powering the Telegram Mini App timed exam.
 */
function createWebAppServer({
  config,
  storage,
  examManager,
  checkChannelSubscriptionById,
  sendTelegramSummary = null,
  now = () => new Date(),
  htmlPath = DEFAULT_HTML_PATH
}) {
  let cachedHtml = null;

  function loadHtml() {
    if (cachedHtml === null || process.env.NODE_ENV !== 'production') {
      cachedHtml = fs.readFileSync(htmlPath, 'utf8');
    }
    return cachedHtml;
  }

  const resetHour =
    config.resetHour !== undefined ? config.resetHour : DEFAULT_RESET_HOUR;
  const resetTimeLabel = formatResetHour(resetHour);

  async function finalizeAndPersist(userId, examId, answers, reason, nowDate) {
    const finalized = examManager.finalizeExam(userId, examId, answers, reason, nowDate);
    if (!finalized.ok) return finalized;

    let updatedUser = await storage.getUser(userId);
    if (!finalized.alreadySubmitted) {
      updatedUser = await persistExamSubmission(storage, userId, finalized.progressItems, nowDate, {
        quotaDayKey: finalized.result.examDayKey
      });
      if (typeof sendTelegramSummary === 'function') {
        const summaryText = formatTelegramExamSummary(finalized.result, updatedUser, {
          dailyLimit: config.dailyLimit,
          resetTimezone: config.resetTimezone,
          resetHour
        });
        await Promise.resolve()
          .then(() => sendTelegramSummary(userId, summaryText))
          .catch((err) => {
            console.error('Failed to send Telegram exam summary:', err && err.message ? err.message : err);
          });
      }
    }

    const remainingToday =
      updatedUser && updatedUser.is_allowed
        ? config.dailyLimit
        : Math.max(0, config.dailyLimit - ((updatedUser && updatedUser.questions_today) || 0));

    return {
      ok: true,
      alreadySubmitted: finalized.alreadySubmitted,
      result: finalized.result,
      remainingToday,
      updatedUser
    };
  }

  async function authenticateAndCheckEligibility(body, { checkChannel = true } = {}) {
    const initData = body && typeof body.initData === 'string' ? body.initData : '';
    const auth = verifyTelegramInitData(initData, config.token, { now });
    if (!auth.ok) {
      return {
        ok: false,
        status: 401,
        error: 'Please open this exam directly from @Roi_chem_bot inside Telegram.',
        code: auth.reason
      };
    }

    const tgUser = auth.user;
    await storage.upsertUser(tgUser, {}, now());
    const storedUser = await storage.syncDailyQuota(tgUser.id, now());

    if (!storedUser || !storedUser.verified) {
      return {
        ok: false,
        status: 403,
        error: 'You must verify your Student ID in the bot (/verify) before taking the exam.',
        code: 'NOT_VERIFIED'
      };
    }

    if (!storedUser.is_allowed && !isValidUzbekPhoneNumber(storedUser.phone_number)) {
      return {
        ok: false,
        status: 403,
        error: 'Only real Uzbekistan (+998) phone numbers are allowed. Please confirm your number in the bot first.',
        code: 'PHONE_NOT_UZBEK'
      };
    }

    if (checkChannel && typeof checkChannelSubscriptionById === 'function') {
      const sub = await checkChannelSubscriptionById(tgUser.id, storedUser);
      if (!sub.ok) {
        return {
          ok: false,
          status: 403,
          error:
            sub.reason === 'NOT_MEMBER'
              ? `Please join ${config.requiredChannel} first to unlock the Chemistry exam.`
              : `Cannot verify membership in ${config.requiredChannel} right now. Please try again shortly.`,
          code: sub.reason || 'CHANNEL_REQUIRED',
          channelUrl: config.requiredChannelUrl
        };
      }
    }

    const remainingToday = storedUser.is_allowed
      ? config.dailyLimit
      : Math.max(0, config.dailyLimit - (storedUser.questions_today || 0));

    return {
      ok: true,
      tgUser,
      storedUser,
      remainingToday
    };
  }

  function buildStudentPayload(storedUser) {
    return {
      telegramId: storedUser.id,
      studentId: storedUser.student_id || '',
      fullName: storedUser.verified_full_name || storedUser.first_name || 'Student',
      group: storedUser.student_group || '',
      faculty: storedUser.student_faculty || '',
      isAllowed: Boolean(storedUser.is_allowed)
    };
  }

  async function requestListener(req, res) {
    try {
      const urlObj = new URL(req.url || '/', 'http://localhost');
      const pathname = urlObj.pathname;

      if (req.method === 'GET' && pathname === '/health') {
        return sendJson(res, 200, { ok: true, service: 'roi-student-bot' });
      }

      if (req.method === 'GET' && (pathname === '/' || pathname === '/exam')) {
        const html = loadHtml();
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer'
        });
        res.end(html);
        return;
      }

      if (req.method === 'POST' && pathname.startsWith('/api/exam/')) {
        let body;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: 'Invalid JSON request payload.', code: err.message });
        }

        // 1. /api/exam/status
        if (pathname === '/api/exam/status') {
          const check = await authenticateAndCheckEligibility(body, { checkChannel: true });
          if (!check.ok) {
            return sendJson(res, check.status, {
              ok: false,
              error: check.error,
              code: check.code,
              channelUrl: check.channelUrl || null
            });
          }

          const nowDate = now();
          let activeExam = examManager.getActiveExam(check.tgUser.id);
          let autoExpiredResult = null;
          let remainingToday = check.remainingToday;

          if (activeExam && examManager.isExpired(activeExam, nowDate)) {
            const finalized = await finalizeAndPersist(
              check.tgUser.id,
              activeExam.examId,
              null,
              'timeout',
              nowDate
            );
            if (finalized.ok) {
              autoExpiredResult = finalized.result;
              remainingToday = finalized.remainingToday;
            }
            activeExam = null;
          }

          return sendJson(res, 200, {
            ok: true,
            student: buildStudentPayload(check.storedUser),
            dailyLimit: config.dailyLimit,
            remainingToday,
            resetTimezone: config.resetTimezone,
            resetHour,
            resetTimeLabel,
            examDurationSeconds: examManager.durationSeconds,
            activeExam: activeExam ? serializeExamForClient(activeExam, nowDate) : null,
            lastResult: autoExpiredResult || examManager.getLatestResult(check.tgUser.id)
          });
        }

        // 2. /api/exam/start
        if (pathname === '/api/exam/start') {
          const check = await authenticateAndCheckEligibility(body, { checkChannel: true });
          if (!check.ok) {
            return sendJson(res, check.status, {
              ok: false,
              error: check.error,
              code: check.code,
              channelUrl: check.channelUrl || null
            });
          }

          const nowDate = now();
          const existing = examManager.getActiveExam(check.tgUser.id);
          if (existing && examManager.isExpired(existing, nowDate)) {
            const finalized = await finalizeAndPersist(
              check.tgUser.id,
              existing.examId,
              null,
              'timeout',
              nowDate
            );
            return sendJson(res, 200, {
              ok: true,
              finished: true,
              student: buildStudentPayload(check.storedUser),
              remainingToday: finalized.remainingToday,
              result: finalized.result
            });
          }

          if (!existing && !check.storedUser.is_allowed && check.remainingToday <= 0) {
            return sendJson(res, 403, {
              ok: false,
              error: `Daily limit reached (${config.dailyLimit}/${config.dailyLimit}). New daily questions open at ${resetTimeLabel} ${config.resetTimezone}!`,
              code: 'DAILY_LIMIT_REACHED'
            });
          }

          const count = Math.min(config.dailyLimit, Math.max(1, check.remainingToday));
          const { exam, resumed } = examManager.startExam(check.tgUser.id, count, nowDate);
          if (!exam) {
            return sendJson(res, 500, { ok: false, error: 'No questions are currently available.' });
          }

          return sendJson(res, 200, {
            ok: true,
            resumed,
            student: buildStudentPayload(check.storedUser),
            dailyLimit: config.dailyLimit,
            remainingToday: check.remainingToday,
            exam: serializeExamForClient(exam, nowDate)
          });
        }

        // 3. /api/exam/save
        if (pathname === '/api/exam/save') {
          const check = await authenticateAndCheckEligibility(body, { checkChannel: false });
          if (!check.ok) {
            return sendJson(res, check.status, { ok: false, error: check.error, code: check.code });
          }

          const nowDate = now();
          const saved = examManager.saveDraftAnswers(
            check.tgUser.id,
            body.examId,
            body.answers,
            nowDate
          );

          if (!saved.ok && saved.reason === 'EXPIRED') {
            const finalized = await finalizeAndPersist(
              check.tgUser.id,
              body.examId,
              body.answers,
              'timeout',
              nowDate
            );
            return sendJson(res, 200, {
              ok: true,
              finished: true,
              remainingToday: finalized.remainingToday,
              result: finalized.result
            });
          }

          if (!saved.ok && saved.reason === 'ALREADY_FINISHED') {
            return sendJson(res, 200, {
              ok: true,
              finished: true,
              remainingToday: check.remainingToday,
              result: saved.result
            });
          }

          if (!saved.ok) {
            return sendJson(res, 404, { ok: false, error: 'Active exam session not found.', code: saved.reason });
          }

          return sendJson(res, 200, {
            ok: true,
            finished: false,
            savedCount: saved.savedCount,
            remainingSeconds: saved.remainingSeconds
          });
        }

        // 4. /api/exam/submit
        if (pathname === '/api/exam/submit') {
          const check = await authenticateAndCheckEligibility(body, { checkChannel: false });
          if (!check.ok) {
            return sendJson(res, check.status, { ok: false, error: check.error, code: check.code });
          }

          const nowDate = now();
          const finalized = await finalizeAndPersist(
            check.tgUser.id,
            body.examId,
            body.answers,
            body.reason || 'manual',
            nowDate
          );

          if (!finalized.ok) {
            return sendJson(res, 404, {
              ok: false,
              error: 'Active exam session not found.',
              code: finalized.reason
            });
          }

          return sendJson(res, 200, {
            ok: true,
            alreadySubmitted: finalized.alreadySubmitted,
            student: buildStudentPayload(check.storedUser),
            dailyLimit: config.dailyLimit,
            remainingToday: finalized.remainingToday,
            resetTimezone: config.resetTimezone,
            resetHour,
            resetTimeLabel,
            result: finalized.result
          });
        }

        return sendJson(res, 404, { ok: false, error: 'API route not found.' });
      }

      return sendJson(res, 404, { ok: false, error: 'Not found.' });
    } catch (err) {
      console.error('WebApp server error:', err);
      return sendJson(res, 500, { ok: false, error: 'Internal server error.' });
    }
  }

  const server = http.createServer(requestListener);
  return { server, requestListener };
}

module.exports = {
  DEFAULT_HTML_PATH,
  verifyTelegramInitData,
  createWebAppServer
};
