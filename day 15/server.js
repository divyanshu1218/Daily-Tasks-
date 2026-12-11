'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const COOKIE_NAME = 'screening_session';
const SESSION_TTL_SECONDS = 60 * 60;
const MAX_REQUEST_BYTES = 64_000;
const MAX_RESUME_CHARACTERS = 40_000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const DEFAULT_CRITERIA = [
  {
    id: 'frontend',
    label: 'Experience with React',
    type: 'evidence',
    terms: ['React'],
  },
  {
    id: 'accessibility',
    label: 'Accessible UI implementation',
    type: 'evidence',
    terms: ['WCAG', 'ARIA', 'screen reader'],
  },
  {
    id: 'experience',
    label: 'At least five years of relevant experience',
    type: 'experience',
    minYears: 5,
  },
];

function safeEqual(left, right) {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length
    && crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function signSession(claims, secret) {
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const signature = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

function verifySession(token, secret, now) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, signature] = parts;
  const expected = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  if (!safeEqual(signature, expected)) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (
      typeof claims.sub !== 'string'
      || claims.sub.length === 0
      || !Number.isSafeInteger(claims.exp)
      || claims.exp <= Math.floor(now() / 1000)
    ) return null;
    return claims;
  } catch {
    return null;
  }
}

function readCookie(request, name) {
  for (const part of (request.headers.cookie || '').split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0 || part.slice(0, separator).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(separator + 1).trim());
    } catch {
      return null;
    }
  }
  return null;
}

function sendJson(response, statusCode, data, headers = {}) {
  response.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...headers,
  });
  response.end(JSON.stringify(data));
}

async function readJson(request) {
  const declaredLength = Number(request.headers['content-length']);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_REQUEST_BYTES) {
    request.resume();
    return { tooLarge: true };
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_REQUEST_BYTES) {
      request.resume();
      return { tooLarge: true };
    }
    chunks.push(chunk);
  }
  try {
    return { body: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
  } catch {
    return { invalid: true };
  }
}

function paragraphEvidence(text, matchIndex) {
  const paragraphs = text.split(/\r?\n/).map((part) => part.trim()).filter(Boolean);
  let offset = 0;
  for (let index = 0; index < paragraphs.length; index += 1) {
    const paragraph = paragraphs[index];
    const paragraphIndex = text.indexOf(paragraph, offset);
    if (matchIndex >= paragraphIndex && matchIndex < paragraphIndex + paragraph.length) {
      return { source: `paragraph ${index + 1}`, text: paragraph.slice(0, 320) };
    }
    offset = paragraphIndex + paragraph.length;
  }
  return { source: 'resume text', text: text.slice(Math.max(0, matchIndex - 100), matchIndex + 220) };
}

function evaluateEvidenceCriterion(text, criterion) {
  const evidence = [];
  for (const term of criterion.terms) {
    const escapedTerm = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = new RegExp(`\\b${escapedTerm}\\b`, 'i').exec(text);
    const index = match ? match.index : -1;
    if (index >= 0) evidence.push({ term, ...paragraphEvidence(text, index) });
  }
  return {
    criterionId: criterion.id,
    label: criterion.label,
    result: evidence.length > 0 ? 'evidence_found' : 'not_found',
    confidence: evidence.length > 0 ? 'direct_text_match' : 'no_direct_evidence',
    evidence,
    note: 'A text match is a lead for reviewer verification, not proof of qualification.',
  };
}

function evaluateExperienceCriterion(text, criterion, currentYear) {
  const claims = [];
  const claimPattern = /\b(\d{1,2})\+?\s+years?\b/gi;
  for (const match of text.matchAll(claimPattern)) {
    claims.push({
      years: Number(match[1]),
      ...paragraphEvidence(text, match.index),
    });
  }

  const dateEvidence = [];
  const dateRanges = [];
  const datePattern = /\b((?:19|20)\d{2})\s*[-–—]\s*((?:(?:19|20)\d{2})|present|current)\b/gi;
  for (const match of text.matchAll(datePattern)) {
    const startYear = Number(match[1]);
    const endYear = /^(present|current)$/i.test(match[2]) ? currentYear : Number(match[2]);
    if (startYear <= endYear && endYear <= currentYear && endYear - startYear <= 60) {
      dateRanges.push({ startYear, endYear });
      dateEvidence.push({
        years: endYear - startYear,
        ...paragraphEvidence(text, match.index),
      });
    }
  }

  dateRanges.sort((left, right) => left.startYear - right.startYear);
  let datedYears = 0;
  let rangeStart;
  let rangeEnd;
  for (const range of dateRanges) {
    if (rangeStart === undefined) {
      rangeStart = range.startYear;
      rangeEnd = range.endYear;
    } else if (range.startYear <= rangeEnd) {
      rangeEnd = Math.max(rangeEnd, range.endYear);
    } else {
      datedYears += rangeEnd - rangeStart;
      rangeStart = range.startYear;
      rangeEnd = range.endYear;
    }
  }
  if (rangeStart !== undefined) datedYears += rangeEnd - rangeStart;

  const claimedYears = claims.length > 0 ? Math.max(...claims.map((claim) => claim.years)) : null;
  const conflict = claimedYears !== null && dateEvidence.length > 0 && claimedYears - datedYears >= 2;
  let result = 'insufficient_evidence';
  if (conflict) result = 'conflicting_evidence';
  else if (claimedYears !== null && claimedYears >= criterion.minYears) result = 'claim_needs_verification';
  else if (dateEvidence.length > 0) result = 'dates_need_context';

  return {
    criterionId: criterion.id,
    label: criterion.label,
    result,
    confidence: conflict ? 'conflicting_sources' : 'unverified_resume_text',
    claimedYears,
    datedYears: dateEvidence.length > 0 ? datedYears : null,
    evidence: [
      ...claims.map((claim) => ({ kind: 'self_reported_claim', ...claim })),
      ...dateEvidence.map((item) => ({ kind: 'dated_role', ...item })),
    ],
    note: `The resume alone cannot establish relevant experience; reviewer verification is required (rubric threshold: ${criterion.minYears} years).`,
  };
}

function evaluateResume(text, criteria, currentYear) {
  return criteria.map((criterion) => (
    criterion.type === 'experience'
      ? evaluateExperienceCriterion(text, criterion, currentYear)
      : evaluateEvidenceCriterion(text, criterion)
  ));
}

function createScreeningApp({
  sessionSecret,
  demoLoginKey,
  allowedOrigins = ['http://localhost:3000', 'http://127.0.0.1:3000'],
  secureCookies = false,
  storageDir = path.join(__dirname, 'private-storage'),
  now = () => Date.now(),
  currentYear = new Date().getUTCFullYear(),
} = {}) {
  if (!sessionSecret || !demoLoginKey) {
    throw new Error('SESSION_SECRET and DEMO_LOGIN_KEY are required');
  }
  if (!Number.isInteger(currentYear)) throw new Error('currentYear must be an integer');

  const resolvedStorageDir = path.resolve(storageDir);
  fs.mkdirSync(resolvedStorageDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(resolvedStorageDir, 0o700);
  const realStorageDir = fs.realpathSync(resolvedStorageDir);
  const realPublicDir = fs.realpathSync(PUBLIC_DIR);
  const relativeStoragePath = path.relative(realPublicDir, realStorageDir);
  if (
    relativeStoragePath === ''
    || (!relativeStoragePath.startsWith(`..${path.sep}`) && relativeStoragePath !== '..')
  ) {
    throw new Error('Private storage must be outside the public directory');
  }

  const statePath = path.join(realStorageDir, 'screenings.json');
  let state = { screenings: [], audit: [] };
  if (fs.existsSync(statePath)) {
    try {
      state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      if (!Array.isArray(state.screenings) || !Array.isArray(state.audit)) {
        throw new Error('State file has an invalid shape');
      }
    } catch (error) {
      throw new Error(`Could not load screening state: ${error.message}`);
    }
  }
  const origins = new Set(allowedOrigins);
  let workerRunning = false;
  const server = http.createServer((request, response) => {
    void handleRequest(request, response).catch((error) => {
      console.error('Request failed:', error);
      if (response.headersSent) response.destroy(error);
      else sendJson(response, 500, { error: 'Internal server error' });
    });
  });

  function persistState() {
    const temporaryPath = `${statePath}.${crypto.randomUUID()}.tmp`;
    let fileDescriptor;
    try {
      fileDescriptor = fs.openSync(temporaryPath, 'wx', 0o600);
      fs.writeFileSync(fileDescriptor, JSON.stringify(state));
      fs.fsyncSync(fileDescriptor);
      fs.closeSync(fileDescriptor);
      fileDescriptor = undefined;
      fs.renameSync(temporaryPath, statePath);
      fs.chmodSync(statePath, 0o600);
    } catch (error) {
      if (fileDescriptor !== undefined) fs.closeSync(fileDescriptor);
      try {
        fs.unlinkSync(temporaryPath);
      } catch (cleanupError) {
        if (cleanupError.code !== 'ENOENT') console.error('State cleanup failed:', cleanupError);
      }
      throw error;
    }
  }

  function recordAudit(screeningId, actor, action, details) {
    state.audit.push({
      id: crypto.randomUUID(),
      screeningId,
      actor,
      action,
      details,
      createdAt: new Date(now()).toISOString(),
    });
  }

  function sessionFor(request) {
    return verifySession(readCookie(request, COOKIE_NAME), sessionSecret, now);
  }

  function screeningResponse(screening) {
    const { resumeKey, ...visible } = screening;
    return visible;
  }

  function findScreening(id) {
    return state.screenings.find((screening) => screening.id === id);
  }

  function scheduleWorker() {
    if (workerRunning) return;
    workerRunning = true;
    setImmediate(() => {
      void processQueue().catch((error) => {
        console.error('Screening queue failed:', error);
      });
    });
  }

  async function processQueue() {
    try {
      while (true) {
        const screening = state.screenings.find((item) => item.status === 'queued');
        if (!screening) return;
        const resumePath = path.join(realStorageDir, `${screening.resumeKey}.txt`);
        try {
          screening.status = 'processing';
          persistState();
          const resumeText = fs.readFileSync(resumePath, 'utf8');
          screening.results = evaluateResume(resumeText, DEFAULT_CRITERIA, currentYear);
          screening.status = 'needs_review';
          screening.completedAt = new Date(now()).toISOString();
          recordAudit(screening.id, 'screening-worker', 'screening.completed', {
            criteriaVersion: screening.criteriaVersion,
          });
          persistState();
        } catch (error) {
          console.error('Screening worker failed:', error);
          screening.status = 'failed';
          screening.failure = 'Screening could not be completed; retry or review manually.';
          persistState();
          recordAudit(screening.id, 'screening-worker', 'screening.failed', {});
          persistState();
        }
      }
    } catch (error) {
      console.error('Screening queue could not continue:', error);
      const activeScreening = state.screenings.find((item) => item.status === 'processing');
      if (activeScreening) {
        activeScreening.status = 'failed';
        activeScreening.failure = 'Screening storage is unavailable; service recovery is required.';
      }
    } finally {
      workerRunning = false;
    }
  }

  async function handleRequest(request, response) {
    const url = new URL(request.url, 'http://localhost');
    if (request.method === 'GET' && url.pathname === '/') {
      response.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      });
      response.end(fs.readFileSync(path.join(PUBLIC_DIR, 'index.html')));
      return;
    }
    if (request.method === 'GET' && url.pathname === '/client.js') {
      response.writeHead(200, {
        'content-type': 'text/javascript; charset=utf-8',
        'cache-control': 'no-store',
      });
      response.end(fs.readFileSync(path.join(PUBLIC_DIR, 'client.js')));
      return;
    }
    if (request.method === 'GET' && url.pathname === '/health') {
      sendJson(response, 200, { ok: true });
      return;
    }
    const originAllowed = origins.has(request.headers.origin);
    if (request.method === 'POST' && url.pathname === '/api/session') {
      if (!originAllowed) {
        sendJson(response, 403, { error: 'Origin not allowed' });
        return;
      }
      const received = await readJson(request);
      if (received.tooLarge) {
        sendJson(response, 413, { error: 'Login request is too large' });
        return;
      }
      if (received.invalid || !received.body || typeof received.body.loginKey !== 'string') {
        sendJson(response, 400, { error: 'Invalid login request' });
        return;
      }
      if (!safeEqual(received.body.loginKey, demoLoginKey)) {
        sendJson(response, 401, { error: 'Invalid login' });
        return;
      }
      const token = signSession({
        sub: 'demo-recruiter',
        exp: Math.floor(now() / 1000) + SESSION_TTL_SECONDS,
      }, sessionSecret);
      const cookie = [
        `${COOKIE_NAME}=${encodeURIComponent(token)}`,
        'Path=/',
        'HttpOnly',
        'SameSite=Strict',
        `Max-Age=${SESSION_TTL_SECONDS}`,
        ...(secureCookies ? ['Secure'] : []),
      ].join('; ');
      sendJson(response, 200, { ok: true }, { 'set-cookie': cookie });
      return;
    }

    const session = sessionFor(request);
    if (!session) {
      sendJson(response, 401, { error: 'Authentication required' });
      return;
    }
    if (request.method === 'GET' && url.pathname === '/api/criteria') {
      sendJson(response, 200, {
        version: 'demo-rubric-v1',
        criteria: DEFAULT_CRITERIA,
      });
      return;
    }
    if (request.method === 'POST' && url.pathname === '/api/screenings') {
      if (!originAllowed) {
        sendJson(response, 403, { error: 'Origin not allowed' });
        return;
      }
      const received = await readJson(request);
      if (received.tooLarge) {
        sendJson(response, 413, { error: 'Request exceeds the 64 KB limit' });
        return;
      }
      const body = received.body;
      if (
        received.invalid
        || !body
        || typeof body.resumeText !== 'string'
        || body.resumeText.trim().length === 0
        || body.resumeText.length > MAX_RESUME_CHARACTERS
        || (body.candidateRef !== undefined
          && (typeof body.candidateRef !== 'string' || body.candidateRef.length > 80))
      ) {
        sendJson(response, 400, {
          error: `Provide resumeText (1–${MAX_RESUME_CHARACTERS} characters) and an optional reference up to 80 characters`,
        });
        return;
      }
      const id = crypto.randomUUID();
      const resumeKey = crypto.randomUUID();
      const resumePath = path.join(realStorageDir, `${resumeKey}.txt`);
      try {
        const fileDescriptor = fs.openSync(resumePath, 'wx', 0o600);
        try {
          fs.writeFileSync(fileDescriptor, body.resumeText);
          fs.fsyncSync(fileDescriptor);
        } finally {
          fs.closeSync(fileDescriptor);
        }
      } catch (error) {
        console.error('Private resume storage failed:', error);
        try {
          fs.unlinkSync(resumePath);
        } catch (cleanupError) {
          if (cleanupError.code !== 'ENOENT') console.error('Resume cleanup failed:', cleanupError);
        }
        sendJson(response, 500, { error: 'Resume could not be stored; screening was not accepted' });
        return;
      }
      const screening = {
        id,
        candidateRef: body.candidateRef?.trim() || 'Unlabelled candidate',
        status: 'queued',
        criteriaVersion: 'demo-rubric-v1',
        createdAt: new Date(now()).toISOString(),
        resumeKey,
      };
      state.screenings.push(screening);
      recordAudit(id, session.sub, 'screening.accepted', {
        criteriaVersion: screening.criteriaVersion,
      });
      try {
        persistState();
      } catch (error) {
        state.screenings = state.screenings.filter((item) => item.id !== id);
        state.audit = state.audit.filter((event) => event.screeningId !== id);
        try {
          fs.unlinkSync(resumePath);
        } catch (cleanupError) {
          if (cleanupError.code !== 'ENOENT') console.error('Resume cleanup failed:', cleanupError);
        }
        console.error('Screening state persistence failed:', error);
        sendJson(response, 500, { error: 'Screening could not be queued; please retry' });
        return;
      }
      sendJson(response, 202, screeningResponse(screening));
      scheduleWorker();
      return;
    }

    if (request.method === 'GET' && url.pathname === '/api/screenings') {
      sendJson(response, 200, {
        screenings: state.screenings.map(screeningResponse),
      });
      return;
    }
    const screeningMatch = url.pathname.match(/^\/api\/screenings\/([0-9a-f-]{36})$/);
    if (request.method === 'GET' && screeningMatch) {
      const screening = findScreening(screeningMatch[1]);
      if (!screening) {
        sendJson(response, 404, { error: 'Screening not found' });
        return;
      }
      let resumeText;
      try {
        resumeText = fs.readFileSync(path.join(realStorageDir, `${screening.resumeKey}.txt`), 'utf8');
      } catch (error) {
        console.error('Private resume read failed:', error);
        sendJson(response, 500, { error: 'Resume source is unavailable; screening needs manual follow-up' });
        return;
      }
      sendJson(response, 200, {
        screening: screeningResponse(screening),
        resumeText,
      });
      return;
    }
    const reviewMatch = url.pathname.match(/^\/api\/screenings\/([0-9a-f-]{36})\/review$/);
    if (request.method === 'POST' && reviewMatch) {
      if (!originAllowed) {
        sendJson(response, 403, { error: 'Origin not allowed' });
        return;
      }
      const screening = findScreening(reviewMatch[1]);
      if (!screening) {
        sendJson(response, 404, { error: 'Screening not found' });
        return;
      }
      if (screening.status !== 'needs_review') {
        sendJson(response, 409, { error: 'Screening is not ready for human review' });
        return;
      }
      const received = await readJson(request);
      const body = received.body;
      const allowedOutcomes = ['advance', 'decline', 'request_information'];
      if (
        received.tooLarge
        || received.invalid
        || !body
        || !allowedOutcomes.includes(body.outcome)
        || typeof body.note !== 'string'
        || body.note.trim().length === 0
        || body.note.length > 1_000
      ) {
        sendJson(response, received.tooLarge ? 413 : 400, {
          error: 'Choose a valid human disposition and provide a note (up to 1,000 characters)',
        });
        return;
      }
      screening.review = {
        outcome: body.outcome,
        note: body.note.trim(),
        reviewer: session.sub,
        reviewedAt: new Date(now()).toISOString(),
      };
      screening.status = 'reviewed';
      recordAudit(screening.id, session.sub, 'screening.reviewed', {
        outcome: body.outcome,
        note: body.note.trim(),
      });
      try {
        persistState();
      } catch (error) {
        screening.status = 'needs_review';
        delete screening.review;
        state.audit.pop();
        console.error('Review persistence failed:', error);
        sendJson(response, 500, { error: 'Review could not be saved; please retry' });
        return;
      }
      sendJson(response, 200, { screening: screeningResponse(screening) });
      return;
    }
    if (request.method === 'GET' && url.pathname === '/api/audit') {
      const screeningId = url.searchParams.get('screeningId');
      const events = state.audit.filter((event) => !screeningId || event.screeningId === screeningId);
      sendJson(response, 200, { events });
      return;
    }
    sendJson(response, 404, { error: 'Not found' });
  }

  scheduleWorker();
  return { server };
}

if (require.main === module) {
  const app = createScreeningApp({
    sessionSecret: process.env.SESSION_SECRET,
    demoLoginKey: process.env.DEMO_LOGIN_KEY,
    allowedOrigins: (process.env.ALLOWED_ORIGINS || 'http://localhost:3000,http://127.0.0.1:3000')
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean),
    secureCookies: process.env.NODE_ENV === 'production',
  });
  const port = Number(process.env.PORT || 3000);
  app.server.listen(port, () => {
    console.log(`Resume screening demo listening on http://localhost:${port}`);
  });
}

module.exports = {
  createScreeningApp,
  evaluateResume,
  signSession,
};
