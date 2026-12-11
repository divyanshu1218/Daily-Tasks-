'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createScreeningApp, signSession } = require('../server');

const ORIGIN = 'http://localhost:3000';
const SECRET = 'test-session-signing-secret';
const LOGIN_KEY = 'test-login-key';
const CONFLICTING_RESUME = [
  'Summary: 8+ years of frontend experience.',
  'Frontend Engineer, Example Co, 2021–2024',
  'Contract UX Engineer, Side project, 2022–2024',
  'Built an accessible React interface with ARIA labels.',
].join('\n');

function sessionCookie(sub = 'demo-recruiter') {
  const token = signSession({
    sub,
    exp: Math.floor(Date.now() / 1000) + 60,
  }, SECRET);
  return `screening_session=${token}`;
}

async function startApp(storageDir) {
  const app = createScreeningApp({
    sessionSecret: SECRET,
    demoLoginKey: LOGIN_KEY,
    allowedOrigins: [ORIGIN],
    storageDir,
    currentYear: 2026,
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const address = app.server.address();
  return {
    ...app,
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: async () => new Promise((resolve, reject) => {
      app.server.close((error) => (error ? reject(error) : resolve()));
    }),
  };
}

async function waitForScreening(baseUrl, id) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const response = await fetch(`${baseUrl}/api/screenings/${id}`, {
      headers: { Cookie: sessionCookie() },
    });
    const { screening } = await response.json();
    if (screening.status !== 'queued' && screening.status !== 'processing') return screening;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Screening worker did not finish in time');
}

test('requires authentication and creates a same-origin HttpOnly session', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'day-15-screening-'));
  const app = await startApp(path.join(directory, 'private'));
  t.after(async () => {
    await app.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const homepage = await fetch(`${app.baseUrl}/`);
  assert.equal(homepage.status, 200);
  assert.match(await homepage.text(), /Resume screening assistant/);
  assert.deepEqual(await (await fetch(`${app.baseUrl}/health`)).json(), { ok: true });
  assert.equal((await fetch(`${app.baseUrl}/api/screenings`)).status, 401);
  const denied = await fetch(`${app.baseUrl}/api/session`, {
    method: 'POST',
    headers: { Origin: 'https://other.example', 'content-type': 'application/json' },
    body: JSON.stringify({ loginKey: LOGIN_KEY }),
  });
  assert.equal(denied.status, 403);

  const login = await fetch(`${app.baseUrl}/api/session`, {
    method: 'POST',
    headers: { Origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ loginKey: LOGIN_KEY }),
  });
  assert.equal(login.status, 200);
  assert.match(login.headers.get('set-cookie'), /HttpOnly/);
  assert.match(login.headers.get('set-cookie'), /SameSite=Strict/);
});

test('queues evidence extraction, flags contradictory dates, and requires an audited human review', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'day-15-screening-'));
  const storageDir = path.join(directory, 'private');
  const app = await startApp(storageDir);
  t.after(async () => {
    await app.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const headers = {
    Cookie: sessionCookie(),
    Origin: ORIGIN,
    'content-type': 'application/json',
  };
  const accepted = await fetch(`${app.baseUrl}/api/screenings`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      candidateRef: 'demo-conflict',
      resumeText: CONFLICTING_RESUME,
    }),
  });
  assert.equal(accepted.status, 202);
  const queued = await accepted.json();
  assert.equal(queued.status, 'queued');
  assert.equal(queued.resumeText, undefined);

  const screening = await waitForScreening(app.baseUrl, queued.id);
  assert.equal(screening.status, 'needs_review');
  assert.equal(screening.review, undefined);
  assert.equal(screening.results.find((item) => item.criterionId === 'experience').result, 'conflicting_evidence');
  assert.equal(screening.results.find((item) => item.criterionId === 'experience').claimedYears, 8);
  assert.equal(screening.results.find((item) => item.criterionId === 'experience').datedYears, 3);
  assert.equal(
    screening.results.find((item) => item.criterionId === 'experience')
      .evidence.filter((item) => item.kind === 'dated_role').length,
    2,
  );
  assert.equal(screening.results.find((item) => item.criterionId === 'frontend').result, 'evidence_found');
  const detailResponse = await fetch(`${app.baseUrl}/api/screenings/${queued.id}`, {
    headers: { Cookie: sessionCookie() },
  });
  const detail = await detailResponse.json();
  assert.equal(detail.resumeText, CONFLICTING_RESUME);

  const files = fs.readdirSync(storageDir);
  const resumeFile = files.find((name) => name.endsWith('.txt'));
  assert.ok(resumeFile);
  assert.equal(fs.statSync(path.join(storageDir, resumeFile)).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(storageDir, 'screenings.json')).mode & 0o777, 0o600);

  const noNote = await fetch(`${app.baseUrl}/api/screenings/${queued.id}/review`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ outcome: 'decline', note: ' ' }),
  });
  assert.equal(noNote.status, 400);
  const review = await fetch(`${app.baseUrl}/api/screenings/${queued.id}/review`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      outcome: 'request_information',
      note: 'Verify employment dates and relevance with the candidate.',
    }),
  });
  assert.equal(review.status, 200);
  const reviewed = await review.json();
  assert.equal(reviewed.screening.status, 'reviewed');
  assert.equal(reviewed.screening.review.outcome, 'request_information');

  const audit = await fetch(`${app.baseUrl}/api/audit?screeningId=${queued.id}`, {
    headers: { Cookie: sessionCookie() },
  });
  const { events } = await audit.json();
  assert.deepEqual(events.map((event) => event.action), [
    'screening.accepted',
    'screening.completed',
    'screening.reviewed',
  ]);
});

test('rejects invalid resume requests and cross-origin state changes without creating records', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'day-15-screening-'));
  const storageDir = path.join(directory, 'private');
  const app = await startApp(storageDir);
  t.after(async () => {
    await app.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const cookie = sessionCookie();
  const invalid = await fetch(`${app.baseUrl}/api/screenings`, {
    method: 'POST',
    headers: { Cookie: cookie, Origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ resumeText: '  ' }),
  });
  assert.equal(invalid.status, 400);

  const crossOrigin = await fetch(`${app.baseUrl}/api/screenings`, {
    method: 'POST',
    headers: { Cookie: cookie, Origin: 'https://other.example', 'content-type': 'application/json' },
    body: JSON.stringify({ resumeText: 'React developer' }),
  });
  assert.equal(crossOrigin.status, 403);

  const oversized = await fetch(`${app.baseUrl}/api/screenings`, {
    method: 'POST',
    headers: { Cookie: cookie, Origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ resumeText: 'x'.repeat(65_000) }),
  });
  assert.equal(oversized.status, 413);
  assert.deepEqual(fs.readdirSync(storageDir), []);
});

test('restores screening and audit state after a server restart', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'day-15-screening-'));
  const storageDir = path.join(directory, 'private');
  let app = await startApp(storageDir);
  t.after(async () => {
    if (app) await app.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const accepted = await fetch(`${app.baseUrl}/api/screenings`, {
    method: 'POST',
    headers: {
      Cookie: sessionCookie(),
      Origin: ORIGIN,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ resumeText: 'React developer' }),
  });
  const { id } = await accepted.json();
  await waitForScreening(app.baseUrl, id);
  await app.close();
  app = await startApp(storageDir);

  const restored = await fetch(`${app.baseUrl}/api/screenings/${id}`, {
    headers: { Cookie: sessionCookie() },
  });
  const { screening } = await restored.json();
  assert.equal(screening.status, 'needs_review');
  assert.ok(screening.results.some((item) => item.result === 'evidence_found'));
});
