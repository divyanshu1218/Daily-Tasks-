'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const COOKIE_NAME = 'analytics_session';
const SESSION_TTL_SECONDS = 60 * 60;
const MAX_UPLOAD_BYTES = 1_000_000;
const MAX_ROWS = 10_000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const CSV_HEADER = 'date,visitors,orders,revenue_minor';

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
    ) {
      return null;
    }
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
    ...headers,
  });
  response.end(JSON.stringify(data));
}

function validIsoDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const timestamp = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value;
}

function parseSalesCsv(buffer) {
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    return { error: 'Upload must be valid UTF-8 CSV' };
  }
  if (text.includes('\0')) return { error: 'CSV contains invalid characters' };

  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  if (lines.shift() !== CSV_HEADER) {
    return { error: `CSV header must be exactly: ${CSV_HEADER}` };
  }
  if (lines.length === 0 || lines.length > MAX_ROWS) {
    return { error: `CSV must contain between 1 and ${MAX_ROWS} data rows` };
  }

  const totals = { visitors: 0, orders: 0, revenueMinor: 0 };
  for (const line of lines) {
    const fields = line.split(',');
    if (
      fields.length !== 4
      || !validIsoDate(fields[0])
      || !fields.slice(1).every((field) => /^(0|[1-9]\d*)$/.test(field))
    ) {
      return { error: 'Each row must have an ISO date and non-negative whole-number metrics' };
    }
    const [visitors, orders, revenueMinor] = fields.slice(1).map(Number);
    if (
      !Number.isSafeInteger(visitors)
      || !Number.isSafeInteger(orders)
      || !Number.isSafeInteger(revenueMinor)
      || orders > visitors
      || !Number.isSafeInteger(totals.visitors + visitors)
      || !Number.isSafeInteger(totals.orders + orders)
      || !Number.isSafeInteger(totals.revenueMinor + revenueMinor)
    ) {
      return { error: 'Metrics must be safe integers and orders cannot exceed visitors' };
    }
    totals.visitors += visitors;
    totals.orders += orders;
    totals.revenueMinor += revenueMinor;
  }

  return {
    metrics: {
      ...totals,
      conversionRate: totals.visitors === 0 ? 0 : totals.orders / totals.visitors,
      rowCount: lines.length,
    },
  };
}

function createAnalyticsApp({
  sessionSecret,
  demoLoginKey,
  allowedOrigins = ['http://localhost:3000', 'http://127.0.0.1:3000'],
  secureCookies = false,
  storageDir = path.join(__dirname, 'private-storage'),
  now = () => Date.now(),
} = {}) {
  if (!sessionSecret || !demoLoginKey) {
    throw new Error('SESSION_SECRET and DEMO_LOGIN_KEY are required');
  }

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
    throw new Error('Upload storage must be outside the public directory');
  }

  const origins = new Set(allowedOrigins);
  const uploads = new Map();
  const server = http.createServer((request, response) => {
    void handleRequest(request, response).catch((error) => {
      console.error('Request failed:', error);
      if (response.headersSent) {
        response.destroy(error);
      } else {
        sendJson(response, 500, { error: 'Internal server error' });
      }
    });
  });

  function sessionFor(request) {
    return verifySession(readCookie(request, COOKIE_NAME), sessionSecret, now);
  }

  function originAllowed(request) {
    return origins.has(request.headers.origin);
  }

  function uploadResponse(upload) {
    return {
      id: upload.id,
      metrics: upload.metrics,
      createdAt: upload.createdAt,
    };
  }

  async function readUpload(request) {
    const declaredLength = Number(request.headers['content-length']);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_UPLOAD_BYTES) {
      request.resume();
      return { tooLarge: true };
    }

    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > MAX_UPLOAD_BYTES) {
        request.resume();
        return { tooLarge: true };
      }
      chunks.push(chunk);
    }
    return { buffer: Buffer.concat(chunks) };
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

    if (request.method === 'POST' && url.pathname === '/api/session') {
      if (!originAllowed(request)) {
        sendJson(response, 403, { error: 'Origin not allowed' });
        return;
      }
      let body;
      try {
        const chunks = [];
        let size = 0;
        for await (const chunk of request) {
          size += chunk.length;
          if (size > 8_192) {
            sendJson(response, 413, { error: 'Login request is too large' });
            return;
          }
          chunks.push(chunk);
        }
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        sendJson(response, 400, { error: 'Invalid login request' });
        return;
      }
      if (!body || typeof body.loginKey !== 'string' || !safeEqual(body.loginKey, demoLoginKey)) {
        sendJson(response, 401, { error: 'Invalid login' });
        return;
      }
      const token = signSession({
        sub: 'analytics-operator',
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

    if (request.method === 'POST' && url.pathname === '/api/uploads') {
      if (!originAllowed(request)) {
        sendJson(response, 403, { error: 'Origin not allowed' });
        return;
      }
      if ((request.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase() !== 'text/csv') {
        sendJson(response, 415, { error: 'Only text/csv uploads are accepted' });
        return;
      }
      const received = await readUpload(request);
      if (received.tooLarge) {
        sendJson(response, 413, { error: 'CSV exceeds the 1 MB upload limit' });
        return;
      }
      const parsed = parseSalesCsv(received.buffer);
      if (parsed.error) {
        sendJson(response, 400, { error: parsed.error });
        return;
      }

      const id = crypto.randomUUID();
      const storedPath = path.join(realStorageDir, `${id}.csv`);
      let fileHandle;
      let created = false;
      try {
        fileHandle = await fs.promises.open(storedPath, 'wx', 0o600);
        created = true;
        await fileHandle.writeFile(received.buffer);
        await fileHandle.sync();
        await fileHandle.close();
        fileHandle = undefined;
      } catch (error) {
        if (fileHandle) await fileHandle.close().catch((closeError) => console.error('Upload close failed:', closeError));
        if (created) {
          await fs.promises.unlink(storedPath).catch((cleanupError) => {
            if (cleanupError.code !== 'ENOENT') console.error('Partial upload cleanup failed:', cleanupError);
          });
        }
        console.error('Upload storage failed:', error);
        sendJson(response, 500, { error: 'Upload could not be stored; please retry' });
        return;
      }
      const upload = {
        id,
        ownerId: session.sub,
        metrics: parsed.metrics,
        createdAt: new Date(now()).toISOString(),
        storedPath,
      };
      uploads.set(id, upload);
      sendJson(response, 201, uploadResponse(upload));
      return;
    }

    if (request.method === 'GET' && url.pathname === '/api/uploads') {
      const ownedUploads = [...uploads.values()]
        .filter((upload) => upload.ownerId === session.sub)
        .map(uploadResponse);
      sendJson(response, 200, { uploads: ownedUploads });
      return;
    }

    const uploadMatch = url.pathname.match(/^\/api\/uploads\/([0-9a-f-]{36})$/);
    if (request.method === 'GET' && uploadMatch) {
      const upload = uploads.get(uploadMatch[1]);
      if (!upload || upload.ownerId !== session.sub) {
        sendJson(response, 404, { error: 'Upload not found' });
        return;
      }
      sendJson(response, 200, uploadResponse(upload));
      return;
    }

    const downloadMatch = url.pathname.match(/^\/api\/uploads\/([0-9a-f-]{36})\/download$/);
    if (request.method === 'GET' && downloadMatch) {
      const upload = uploads.get(downloadMatch[1]);
      if (!upload || upload.ownerId !== session.sub) {
        sendJson(response, 404, { error: 'Upload not found' });
        return;
      }
      response.writeHead(200, {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="${upload.id}.csv"`,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      response.end(await fs.promises.readFile(upload.storedPath));
      return;
    }

    sendJson(response, 404, { error: 'Not found' });
  }

  return { server };
}

if (require.main === module) {
  const app = createAnalyticsApp({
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
    console.log(`Analytics upload demo listening on http://localhost:${port}`);
  });
}

module.exports = { createAnalyticsApp, parseSalesCsv, signSession };
