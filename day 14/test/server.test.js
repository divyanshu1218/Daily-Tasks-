'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAnalyticsApp, signSession } = require('../server');

const ORIGIN = 'http://localhost:3000';
const SECRET = 'test-session-signing-secret';
const LOGIN_KEY = 'test-login-key';
const VALID_CSV = [
  'date,visitors,orders,revenue_minor',
  '2026-12-01,100,5,12500',
  '2026-12-02,200,10,25000',
].join('\n');

async function startApp() {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'day-14-upload-'));
  const storageDir = path.join(temporaryDirectory, 'private');
  const app = createAnalyticsApp({
    sessionSecret: SECRET,
    demoLoginKey: LOGIN_KEY,
    allowedOrigins: [ORIGIN],
    storageDir,
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const address = app.server.address();
  return {
    ...app,
    baseUrl: `http://127.0.0.1:${address.port}`,
    storageDir,
    close: async () => {
      await new Promise((resolve, reject) => {
        app.server.close((error) => (error ? reject(error) : resolve()));
      });
      fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    },
  };
}

function sessionCookie(sub = 'analytics-operator') {
  const token = signSession({
    sub,
    exp: Math.floor(Date.now() / 1000) + 60,
  }, SECRET);
  return `analytics_session=${token}`;
}

async function uploadCsv(baseUrl, csv = VALID_CSV, options = {}) {
  return fetch(`${baseUrl}/api/uploads`, {
    method: 'POST',
    headers: {
      Cookie: options.cookie || sessionCookie(),
      Origin: options.origin || ORIGIN,
      'content-type': options.contentType || 'text/csv',
    },
    body: csv,
  });
}

test('requires authentication and exchanges a valid login for an HttpOnly session', async (t) => {
  const app = await startApp();
  t.after(() => app.close());

  const unauthenticated = await fetch(`${app.baseUrl}/api/uploads`);
  assert.equal(unauthenticated.status, 401);

  const login = await fetch(`${app.baseUrl}/api/session`, {
    method: 'POST',
    headers: { Origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ loginKey: LOGIN_KEY }),
  });
  assert.equal(login.status, 200);
  assert.match(login.headers.get('set-cookie'), /HttpOnly/);
  assert.match(login.headers.get('set-cookie'), /SameSite=Strict/);
});

test('validates sales CSV, stores it under a generated private name, and returns funnel metrics', async (t) => {
  const app = await startApp();
  t.after(() => app.close());

  const response = await uploadCsv(app.baseUrl);
  assert.equal(response.status, 201);
  const upload = await response.json();
  assert.match(upload.id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(upload.metrics, {
    visitors: 300,
    orders: 15,
    revenueMinor: 37500,
    conversionRate: 0.05,
    rowCount: 2,
  });

  const files = fs.readdirSync(app.storageDir);
  assert.deepEqual(files, [`${upload.id}.csv`]);
  assert.equal(fs.readFileSync(path.join(app.storageDir, files[0]), 'utf8'), VALID_CSV);
  assert.equal(fs.statSync(path.join(app.storageDir, files[0])).mode & 0o777, 0o600);
  assert.equal(fs.statSync(app.storageDir).mode & 0o777, 0o700);
});

test('rejects invalid media type, malformed metrics, and oversized uploads without storing files', async (t) => {
  const app = await startApp();
  t.after(() => app.close());

  assert.equal((await uploadCsv(app.baseUrl, VALID_CSV, { contentType: 'application/octet-stream' })).status, 415);
  assert.equal((await uploadCsv(app.baseUrl, `${VALID_CSV}\n2026-12-03,2,3,200`)).status, 400);
  assert.equal((await uploadCsv(app.baseUrl, `${VALID_CSV}\n2026-02-31,2,1,200`)).status, 400);
  assert.equal((await uploadCsv(app.baseUrl, Buffer.alloc(1_000_001))).status, 413);
  assert.deepEqual(fs.readdirSync(app.storageDir), []);
});

test('enforces same-origin uploads and account-scoped summaries and downloads', async (t) => {
  const app = await startApp();
  t.after(() => app.close());

  assert.equal((await uploadCsv(app.baseUrl, VALID_CSV, { origin: 'https://other.example' })).status, 403);
  const created = await uploadCsv(app.baseUrl);
  const upload = await created.json();

  const otherAccount = { Cookie: sessionCookie('another-operator') };
  const detail = await fetch(`${app.baseUrl}/api/uploads/${upload.id}`, { headers: otherAccount });
  const download = await fetch(`${app.baseUrl}/api/uploads/${upload.id}/download`, { headers: otherAccount });
  assert.equal(detail.status, 404);
  assert.equal(download.status, 404);

  const ownerDownload = await fetch(`${app.baseUrl}/api/uploads/${upload.id}/download`, {
    headers: { Cookie: sessionCookie() },
  });
  assert.equal(ownerDownload.status, 200);
  assert.equal(ownerDownload.headers.get('content-type'), 'text/csv; charset=utf-8');
  assert.equal(await ownerDownload.text(), VALID_CSV);
});
