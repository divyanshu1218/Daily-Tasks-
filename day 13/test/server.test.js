'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');
const { createPortal, signSession } = require('../server');

const ORIGIN = 'http://localhost:3000';
const SECRET = 'test-session-signing-secret';
const LOGIN_KEY = 'test-login-key';

async function startPortal(options = {}) {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'day-13-progress-'));
  const dataFile = options.dataFile || path.join(temporaryDirectory, 'campaign-state.json');
  const portal = createPortal({
    sessionSecret: SECRET,
    demoLoginKey: LOGIN_KEY,
    allowedOrigins: [ORIGIN],
    replayLimit: 2,
    dataFile,
    campaigns: [{
      id: 'spring-relief',
      name: 'Spring Relief Fund',
      raisedAmountMinor: 1000,
      goalAmountMinor: 5000,
      donorCount: 2,
      currency: 'USD',
      sequence: 0,
      updatedAt: '2026-12-08T00:00:00.000Z',
    }],
    ...options,
  });
  await new Promise((resolve) => portal.server.listen(0, '127.0.0.1', resolve));
  const address = portal.server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    ...portal,
    baseUrl,
    dataFile,
    close: async () => {
      for (const client of portal.webSocketServer.clients) client.terminate();
      await new Promise((resolve, reject) => {
        portal.server.close((error) => (error ? reject(error) : resolve()));
      });
      fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    },
  };
}

function sessionCookie(campaignIds = ['spring-relief']) {
  const token = signSession({
    sub: 'test-user',
    campaignIds,
    exp: Math.floor(Date.now() / 1000) + 60,
  }, SECRET);
  return `portal_session=${token}`;
}

async function openSocket(baseUrl, cookie = sessionCookie(), origin = ORIGIN) {
  const socket = new WebSocket(baseUrl.replace('http:', 'ws:') + '/ws', {
    headers: { Cookie: cookie, Origin: origin },
  });
  await new Promise((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
  return socket;
}

function nextMessage(socket) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Timed out waiting for WebSocket message')), 1000);
    socket.once('message', (data) => {
      clearTimeout(timeout);
      resolve(JSON.parse(data.toString()));
    });
  });
}

function nextMessages(socket, count) {
  return new Promise((resolve, reject) => {
    const messages = [];
    const timeout = setTimeout(() => {
      socket.off('message', onMessage);
      reject(new Error('Timed out waiting for WebSocket messages'));
    }, 1000);
    function onMessage(data) {
      messages.push(JSON.parse(data.toString()));
      if (messages.length === count) {
        clearTimeout(timeout);
        socket.off('message', onMessage);
        resolve(messages);
      }
    }
    socket.on('message', onMessage);
  });
}

test('serves the dashboard and exchanges the demo login key for an HttpOnly session', async (t) => {
  const portal = await startPortal();
  t.after(() => portal.close());

  const page = await fetch(portal.baseUrl);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Spring Relief Fund/);
  const client = await fetch(`${portal.baseUrl}/client.js`);
  assert.equal(client.status, 200);
  assert.match(await client.text(), /WebSocket/);

  const login = await fetch(`${portal.baseUrl}/api/session`, {
    method: 'POST',
    headers: { Origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ loginKey: LOGIN_KEY }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie');
  assert.match(cookie, /HttpOnly/);

  const snapshot = await fetch(`${portal.baseUrl}/api/campaigns/spring-relief`, {
    headers: { Cookie: cookie.split(';', 1)[0] },
  });
  assert.equal(snapshot.status, 200);
  assert.equal((await snapshot.json()).type, 'campaign.progress.snapshot');
});

async function postDonation(baseUrl, amountMinor, cookie = sessionCookie(), origin = ORIGIN) {
  return fetch(`${baseUrl}/api/campaigns/spring-relief/donations`, {
    method: 'POST',
    headers: {
      Cookie: cookie,
      Origin: origin,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ amountMinor }),
  });
}

test('subscribes with a snapshot and publishes committed aggregate progress', async (t) => {
  const portal = await startPortal();
  t.after(() => portal.close());
  const socket = await openSocket(portal.baseUrl);
  t.after(() => socket.close());

  const firstMessage = nextMessage(socket);
  socket.send(JSON.stringify({
    type: 'campaign.progress.subscribe',
    campaignId: 'spring-relief',
  }));
  const snapshot = await firstMessage;
  assert.equal(snapshot.type, 'campaign.progress.snapshot');
  assert.equal(snapshot.sequence, 0);

  const updateMessage = nextMessage(socket);
  const response = await postDonation(portal.baseUrl, 500);
  assert.equal(response.status, 201);
  const savedProgress = await response.json();
  const update = await updateMessage;
  assert.equal(update.type, 'campaign.progress.updated');
  assert.equal(update.sequence, 1);
  assert.equal(update.raisedAmountMinor, 1500);
  assert.equal(update.donorCount, 3);
  assert.equal(savedProgress.sequence, update.sequence);
});

test('replays events after the supplied sequence and snapshots when the cursor is too old', async (t) => {
  const portal = await startPortal();
  t.after(() => portal.close());
  await postDonation(portal.baseUrl, 100);
  await postDonation(portal.baseUrl, 100);
  await postDonation(portal.baseUrl, 100);

  const replaySocket = await openSocket(portal.baseUrl);
  t.after(() => replaySocket.close());
  const replayMessages = nextMessages(replaySocket, 2);
  replaySocket.send(JSON.stringify({
    type: 'campaign.progress.subscribe',
    campaignId: 'spring-relief',
    afterSequence: 1,
  }));
  const [replay, secondReplay] = await replayMessages;
  assert.equal(replay.type, 'campaign.progress.updated');
  assert.equal(replay.sequence, 2);
  assert.equal(secondReplay.sequence, 3);

  const staleCursorSocket = await openSocket(portal.baseUrl);
  t.after(() => staleCursorSocket.close());
  const snapshotMessage = nextMessage(staleCursorSocket);
  staleCursorSocket.send(JSON.stringify({
    type: 'campaign.progress.subscribe',
    campaignId: 'spring-relief',
    afterSequence: 0,
  }));
  const snapshot = await snapshotMessage;
  assert.equal(snapshot.type, 'campaign.progress.snapshot');
  assert.equal(snapshot.sequence, 3);
});

test('restores persisted progress and replay events in a fresh server instance', async (t) => {
  const original = await startPortal();
  t.after(() => original.close());
  await postDonation(original.baseUrl, 100);
  await postDonation(original.baseUrl, 200);

  const restarted = await startPortal({ dataFile: original.dataFile });
  t.after(() => restarted.close());
  const response = await fetch(`${restarted.baseUrl}/api/campaigns/spring-relief`, {
    headers: { Cookie: sessionCookie() },
  });
  const snapshot = await response.json();
  assert.equal(snapshot.sequence, 2);
  assert.equal(snapshot.raisedAmountMinor, 1300);

  const socket = await openSocket(restarted.baseUrl);
  t.after(() => socket.close());
  const replayMessages = nextMessages(socket, 2);
  socket.send(JSON.stringify({
    type: 'campaign.progress.subscribe',
    campaignId: 'spring-relief',
    afterSequence: 0,
  }));
  const replay = await replayMessages;
  assert.deepEqual(replay.map((event) => event.sequence), [1, 2]);
});

test('rejects unauthorized subscriptions and cross-origin handshakes', async (t) => {
  const portal = await startPortal();
  t.after(() => portal.close());

  const unauthorizedSocket = await openSocket(portal.baseUrl, sessionCookie([]));
  t.after(() => unauthorizedSocket.close());
  const errorMessage = nextMessage(unauthorizedSocket);
  unauthorizedSocket.send(JSON.stringify({
    type: 'campaign.progress.subscribe',
    campaignId: 'spring-relief',
  }));
  const error = await errorMessage;
  assert.equal(error.type, 'campaign.error');
  assert.equal(error.code, 'NOT_FOUND_OR_FORBIDDEN');

  await assert.rejects(
    openSocket(portal.baseUrl, sessionCookie(), 'https://attacker.example'),
    /Unexpected server response: 403/,
  );
});
