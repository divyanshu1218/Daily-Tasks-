'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const WebSocket = require('ws');

const COOKIE_NAME = 'portal_session';
const SESSION_TTL_SECONDS = 60 * 60;
const MAX_BODY_BYTES = 8 * 1024;
const MAX_SUBSCRIPTIONS = 5;
const ASSET_DIR = path.join(__dirname, 'public');

const DEFAULT_CAMPAIGNS = [
  {
    id: 'spring-relief',
    name: 'Spring Relief Fund',
    raisedAmountMinor: 1250000,
    goalAmountMinor: 2000000,
    donorCount: 84,
    currency: 'USD',
    sequence: 0,
    updatedAt: new Date().toISOString(),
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
      || !Array.isArray(claims.campaignIds)
      || !claims.campaignIds.every((id) => typeof id === 'string')
      || !Number.isSafeInteger(claims.exp)
      || claims.exp <= Math.floor(now() / 1000)
    ) {
      return null;
    }
    return claims;
  } catch {
    return null;
  }
}

function readCookie(request, name) {
  const header = request.headers.cookie || '';
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === name) {
      try {
        return decodeURIComponent(part.slice(separator + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

function sendJson(response, statusCode, data, headers = {}) {
  response.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...headers,
  });
  response.end(JSON.stringify(data));
}

function rejectUpgrade(socket, statusCode, message) {
  socket.write(`HTTP/1.1 ${statusCode} ${message}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

function validStoredCampaign(campaign, expected, replayLimit) {
  if (
    campaign.id !== expected.id
    || campaign.name !== expected.name
    || campaign.currency !== expected.currency
    || !Number.isSafeInteger(campaign.raisedAmountMinor)
    || campaign.raisedAmountMinor < 0
    || !Number.isSafeInteger(campaign.goalAmountMinor)
    || campaign.goalAmountMinor <= 0
    || !Number.isSafeInteger(campaign.donorCount)
    || campaign.donorCount < 0
    || !Number.isSafeInteger(campaign.sequence)
    || campaign.sequence < 0
    || typeof campaign.updatedAt !== 'string'
    || !Array.isArray(campaign.events)
    || campaign.events.length > replayLimit
  ) {
    return false;
  }

  let previousSequence = null;
  for (const event of campaign.events) {
    if (
      event.type !== 'campaign.progress.updated'
      || typeof event.eventId !== 'string'
      || event.campaignId !== campaign.id
      || !Number.isSafeInteger(event.sequence)
      || (previousSequence !== null && event.sequence !== previousSequence + 1)
    ) {
      return false;
    }
    previousSequence = event.sequence;
  }
  return campaign.events.length === 0
    ? campaign.sequence === 0
    : campaign.events.at(-1).sequence === campaign.sequence;
}

function loadCampaignStore(initialCampaigns, dataFile, replayLimit) {
  const initialById = new Map(initialCampaigns.map((campaign) => [campaign.id, campaign]));
  if (!dataFile || !fs.existsSync(dataFile)) {
    return new Map(initialCampaigns.map((campaign) => [
      campaign.id,
      { ...campaign, events: [] },
    ]));
  }

  const saved = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  if (
    saved.version !== 1
    || !Array.isArray(saved.campaigns)
    || saved.campaigns.length !== initialById.size
  ) {
    throw new Error('Campaign state file has an unsupported or invalid format');
  }

  const storedById = new Map(saved.campaigns.map((campaign) => [campaign.id, campaign]));
  if (storedById.size !== initialById.size) {
    throw new Error('Campaign state file contains duplicate campaign IDs');
  }
  for (const [id, initial] of initialById) {
    const stored = storedById.get(id);
    if (!stored || !validStoredCampaign(stored, initial, replayLimit)) {
      throw new Error(`Campaign state for "${id}" is invalid`);
    }
  }

  return new Map([...storedById].map(([id, campaign]) => [
    id,
    { ...campaign, events: [...campaign.events] },
  ]));
}

function persistCampaignStore(campaignStore, changedCampaign, updatedCampaign, dataFile) {
  if (!dataFile) return;
  const directory = path.dirname(dataFile);
  fs.mkdirSync(directory, { recursive: true });
  const campaigns = [...campaignStore.values()].map((campaign) => (
    campaign === changedCampaign ? updatedCampaign : campaign
  ));
  const contents = JSON.stringify({ version: 1, campaigns });
  const temporaryFile = `${dataFile}.${process.pid}.${crypto.randomUUID()}.tmp`;
  let descriptor;
  try {
    descriptor = fs.openSync(temporaryFile, 'wx', 0o600);
    fs.writeFileSync(descriptor, contents);
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    fs.renameSync(temporaryFile, dataFile);
  } catch (error) {
    if (descriptor !== undefined) fs.closeSync(descriptor);
    if (fs.existsSync(temporaryFile)) fs.unlinkSync(temporaryFile);
    throw error;
  }
}

function createPortal({
  sessionSecret,
  demoLoginKey,
  allowedOrigins = ['http://localhost:3000', 'http://127.0.0.1:3000'],
  secureCookies = false,
  replayLimit = 100,
  campaigns = DEFAULT_CAMPAIGNS,
  dataFile = path.join(__dirname, 'data', 'campaign-state.json'),
  now = () => Date.now(),
} = {}) {
  if (!sessionSecret || !demoLoginKey) {
    throw new Error('SESSION_SECRET and DEMO_LOGIN_KEY are required');
  }
  if (!Number.isSafeInteger(replayLimit) || replayLimit < 1) {
    throw new Error('replayLimit must be a positive safe integer');
  }

  const origins = new Set(allowedOrigins);
  const resolvedDataFile = dataFile ? path.resolve(dataFile) : null;
  const campaignStore = loadCampaignStore(campaigns, resolvedDataFile, replayLimit);
  const server = http.createServer((request, response) => {
    void handleHttp(request, response).catch((error) => {
      console.error('Request failed:', error);
      if (response.headersSent) {
        response.destroy(error);
      } else {
        sendJson(response, 500, { error: 'Internal server error' });
      }
    });
  });
  const webSocketServer = new WebSocket.Server({
    noServer: true,
    maxPayload: 4096,
    perMessageDeflate: false,
  });

  function authorize(request) {
    const token = readCookie(request, COOKIE_NAME);
    return verifySession(token, sessionSecret, now);
  }

  function hasAllowedOrigin(request) {
    return origins.has(request.headers.origin);
  }

  function snapshot(campaign) {
    const {
      events,
      ...progress
    } = campaign;
    return {
      type: 'campaign.progress.snapshot',
      ...progress,
    };
  }

  function publish(event) {
    for (const client of webSocketServer.clients) {
      if (
        client.readyState === WebSocket.OPEN
        && client.subscriptions.has(event.campaignId)
      ) {
        client.send(JSON.stringify(event));
      }
    }
  }

  function commitDonation(campaign, amountMinor) {
    const raisedAmountMinor = campaign.raisedAmountMinor + amountMinor;
    if (
      !Number.isSafeInteger(raisedAmountMinor)
      || !Number.isSafeInteger(campaign.donorCount + 1)
      || !Number.isSafeInteger(campaign.sequence + 1)
    ) {
      throw new RangeError('Raised amount exceeds the supported range');
    }

    const event = {
      type: 'campaign.progress.updated',
      eventId: crypto.randomUUID(),
      campaignId: campaign.id,
      sequence: campaign.sequence + 1,
      raisedAmountMinor,
      goalAmountMinor: campaign.goalAmountMinor,
      donorCount: campaign.donorCount + 1,
      currency: campaign.currency,
      updatedAt: new Date(now()).toISOString(),
    };
    const updatedCampaign = {
      ...campaign,
      raisedAmountMinor,
      donorCount: event.donorCount,
      sequence: event.sequence,
      updatedAt: event.updatedAt,
      events: [...campaign.events, event].slice(-replayLimit),
    };

    persistCampaignStore(campaignStore, campaign, updatedCampaign, resolvedDataFile);
    Object.assign(campaign, updatedCampaign);
    publish(event);
    return snapshot(campaign);
  }

  async function handleHttp(request, response) {
    const url = new URL(request.url, 'http://localhost');
    if (request.method === 'GET' && url.pathname === '/') {
      response.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      });
      response.end(fs.readFileSync(path.join(ASSET_DIR, 'index.html')));
      return;
    }
    if (request.method === 'GET' && url.pathname === '/client.js') {
      response.writeHead(200, {
        'content-type': 'text/javascript; charset=utf-8',
        'cache-control': 'no-store',
      });
      response.end(fs.readFileSync(path.join(ASSET_DIR, 'client.js')));
      return;
    }
    if (request.method === 'GET' && url.pathname === '/progress-state.js') {
      response.writeHead(200, {
        'content-type': 'text/javascript; charset=utf-8',
        'cache-control': 'no-store',
      });
      response.end(fs.readFileSync(path.join(ASSET_DIR, 'progress-state.js')));
      return;
    }
    if (request.method === 'GET' && url.pathname === '/health') {
      sendJson(response, 200, { ok: true });
      return;
    }

    if (request.method === 'POST' && url.pathname === '/api/session') {
      if (!hasAllowedOrigin(request)) {
        sendJson(response, 403, { error: 'Origin not allowed' });
        return;
      }
      const body = await readJsonBody(request);
      if (!body || typeof body.loginKey !== 'string' || !safeEqual(body.loginKey, demoLoginKey)) {
        sendJson(response, 401, { error: 'Invalid login' });
        return;
      }
      const token = signSession({
        sub: 'demo-donor',
        campaignIds: [...campaignStore.keys()],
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

    const session = authorize(request);
    if (!session) {
      sendJson(response, 401, { error: 'Authentication required' });
      return;
    }

    const campaignMatch = url.pathname.match(/^\/api\/campaigns\/([A-Za-z0-9_-]+)$/);
    if (request.method === 'GET' && campaignMatch) {
      const campaignId = campaignMatch[1];
      const campaign = campaignStore.get(campaignId);
      if (!campaign || !session.campaignIds.includes(campaignId)) {
        sendJson(response, 404, { error: 'Campaign not found' });
        return;
      }
      sendJson(response, 200, snapshot(campaign));
      return;
    }

    const donationMatch = url.pathname.match(/^\/api\/campaigns\/([A-Za-z0-9_-]+)\/donations$/);
    if (request.method === 'POST' && donationMatch) {
      if (!hasAllowedOrigin(request)) {
        sendJson(response, 403, { error: 'Origin not allowed' });
        return;
      }
      const campaignId = donationMatch[1];
      const campaign = campaignStore.get(campaignId);
      if (!campaign || !session.campaignIds.includes(campaignId)) {
        sendJson(response, 404, { error: 'Campaign not found' });
        return;
      }
      const body = await readJsonBody(request);
      if (
        !body
        || !Number.isSafeInteger(body.amountMinor)
        || body.amountMinor <= 0
        || body.amountMinor > 100_000_000
      ) {
        sendJson(response, 400, { error: 'amountMinor must be a positive integer in minor currency units' });
        return;
      }
      try {
        sendJson(response, 201, commitDonation(campaign, body.amountMinor));
      } catch (error) {
        if (error instanceof RangeError) {
          sendJson(response, 409, { error: 'Campaign total exceeds the supported range' });
          return;
        }
        throw error;
      }
      return;
    }

    sendJson(response, 404, { error: 'Not found' });
  }

  async function readJsonBody(request) {
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        return null;
      }
      chunks.push(chunk);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return null;
    }
  }

  server.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname !== '/ws') {
      rejectUpgrade(socket, 404, 'Not Found');
      return;
    }
    if (!hasAllowedOrigin(request)) {
      rejectUpgrade(socket, 403, 'Forbidden');
      return;
    }
    const session = authorize(request);
    if (!session) {
      rejectUpgrade(socket, 401, 'Unauthorized');
      return;
    }

    webSocketServer.handleUpgrade(request, socket, head, (client) => {
      client.session = session;
      client.subscriptions = new Set();
      webSocketServer.emit('connection', client, request);
    });
  });

  webSocketServer.on('connection', (client) => {
    client.on('message', (rawMessage) => {
      if (client.session.exp <= Math.floor(now() / 1000)) {
        client.close(4401, 'Session expired');
        return;
      }
      let message;
      try {
        message = JSON.parse(rawMessage.toString());
      } catch {
        client.send(JSON.stringify({ type: 'campaign.error', code: 'INVALID_MESSAGE' }));
        return;
      }
      if (
        !message
        || message.type !== 'campaign.progress.subscribe'
        || typeof message.campaignId !== 'string'
        || !/^[A-Za-z0-9_-]{1,80}$/.test(message.campaignId)
      ) {
        client.send(JSON.stringify({ type: 'campaign.error', code: 'INVALID_MESSAGE' }));
        return;
      }
      const campaignId = message.campaignId;
      const campaign = campaignStore.get(campaignId);
      if (!campaign || !client.session.campaignIds.includes(campaignId)) {
        client.send(JSON.stringify({
          type: 'campaign.error',
          campaignId,
          code: 'NOT_FOUND_OR_FORBIDDEN',
        }));
        return;
      }
      if (!client.subscriptions.has(campaignId) && client.subscriptions.size >= MAX_SUBSCRIPTIONS) {
        client.send(JSON.stringify({
          type: 'campaign.error',
          campaignId,
          code: 'SUBSCRIPTION_LIMIT',
        }));
        return;
      }
      client.subscriptions.add(campaignId);

      if (message.afterSequence === undefined) {
        client.send(JSON.stringify(snapshot(campaign)));
        return;
      }
      if (!Number.isSafeInteger(message.afterSequence) || message.afterSequence < 0) {
        client.send(JSON.stringify({
          type: 'campaign.error',
          campaignId,
          code: 'INVALID_CURSOR',
        }));
        return;
      }

      const cursor = message.afterSequence;
      const earliestSequence = campaign.events[0]?.sequence ?? campaign.sequence + 1;
      const cursorOutsideWindow = cursor < earliestSequence - 1 || cursor > campaign.sequence;
      if (cursorOutsideWindow) {
        client.send(JSON.stringify(snapshot(campaign)));
        return;
      }
      const replay = campaign.events.filter((event) => event.sequence > cursor);
      if (replay.length === 0) {
        client.send(JSON.stringify(snapshot(campaign)));
        return;
      }
      for (const event of replay) client.send(JSON.stringify(event));
    });
  });

  const expirySweep = setInterval(() => {
    const currentTime = Math.floor(now() / 1000);
    for (const client of webSocketServer.clients) {
      if (client.session.exp <= currentTime) client.close(4401, 'Session expired');
    }
  }, 15_000);
  expirySweep.unref();
  server.on('close', () => clearInterval(expirySweep));

  return { server, webSocketServer };
}

if (require.main === module) {
  const portal = createPortal({
    sessionSecret: process.env.SESSION_SECRET,
    demoLoginKey: process.env.DEMO_LOGIN_KEY,
    allowedOrigins: (process.env.ALLOWED_ORIGINS || 'http://localhost:3000,http://127.0.0.1:3000')
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean),
    secureCookies: process.env.NODE_ENV === 'production',
  });
  const port = Number(process.env.PORT || 3000);
  portal.server.listen(port, () => {
    console.log(`Donation campaign demo listening on http://localhost:${port}`);
  });
}

module.exports = {
  createPortal,
  signSession,
};
