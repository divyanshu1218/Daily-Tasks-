'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const COOKIE_NAME = 'marketplace_session';
const SESSION_TTL_SECONDS = 60 * 60;
const MAX_REQUEST_BYTES = 64_000;
const MAX_ATTEMPTS = 3;
const MAX_BACKOFF_MS = 30_000;
const PUBLIC_DIR = path.join(__dirname, 'public');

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
  const receivedBytes = Buffer.from(signature);
  const expectedBytes = Buffer.from(expected);
  if (
    receivedBytes.length !== expectedBytes.length
    || !crypto.timingSafeEqual(receivedBytes, expectedBytes)
  ) return null;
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

function normalizeText(value) {
  return value.toLocaleLowerCase().replace(/\s+/g, ' ').trim();
}

function validIdempotencyKey(value) {
  return typeof value === 'string'
    && value.length >= 8
    && value.length <= 128
    && /^[A-Za-z0-9._:-]+$/.test(value);
}

function fingerprint(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function publicJob(job) {
  return {
    id: job.id,
    type: job.type,
    status: job.status,
    payload: { ...job.payload },
    listingId: job.payload.listingId,
    listingVersion: job.payload.listingVersion,
    attempt: job.attempt,
    maxAttempts: job.maxAttempts,
    nextAttemptAt: job.nextAttemptAt || null,
    lastError: job.lastError || null,
    createdAt: job.createdAt,
    completedAt: job.completedAt || null,
    redriveCount: job.redriveCount,
  };
}

function publicListing(listing, jobs) {
  const job = jobs.find((item) => item.id === listing.indexJobId);
  return {
    id: listing.id,
    sellerId: listing.sellerId,
    title: listing.title,
    description: listing.description,
    priceMinor: listing.priceMinor,
    availableStock: listing.availableStock,
    status: listing.status,
    version: listing.version,
    job: job ? publicJob(job) : null,
    createdAt: listing.createdAt,
  };
}

function createMarketplaceApp({
  sessionSecret,
  demoLoginKey,
  allowedOrigins = ['http://localhost:3000', 'http://127.0.0.1:3000'],
  secureCookies = false,
  storageDir = path.join(__dirname, 'private-storage'),
  now = () => Date.now(),
  retryBaseMs = 1_000,
  retryCapMs = MAX_BACKOFF_MS,
  retryJitterRatio = 0.2,
  maxAttempts = MAX_ATTEMPTS,
  indexListing = async (listing) => ({
    listingId: listing.id,
    listingVersion: listing.version,
    normalizedText: normalizeText(`${listing.title} ${listing.description}`),
    indexedAt: new Date(now()).toISOString(),
  }),
} = {}) {
  if (!sessionSecret || !demoLoginKey) {
    throw new Error('SESSION_SECRET and DEMO_LOGIN_KEY are required');
  }
  if (
    !Number.isSafeInteger(retryBaseMs)
    || retryBaseMs < 0
    || !Number.isSafeInteger(retryCapMs)
    || retryCapMs < retryBaseMs
    || !Number.isFinite(retryJitterRatio)
    || retryJitterRatio < 0
    || retryJitterRatio > 1
    || !Number.isSafeInteger(maxAttempts)
    || maxAttempts < 1
  ) {
    throw new Error('Invalid retry configuration');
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
    throw new Error('Marketplace storage must be outside the public directory');
  }

  const statePath = path.join(realStorageDir, 'marketplace.json');
  let state = {
    listings: [],
    searchIndex: [],
    orders: [],
    jobs: [],
    deadLetters: [],
    idempotency: [],
    audit: [],
  };
  if (fs.existsSync(statePath)) {
    try {
      state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      for (const key of ['listings', 'searchIndex', 'orders', 'jobs', 'deadLetters', 'idempotency', 'audit']) {
        if (!Array.isArray(state[key])) throw new Error(`State file is missing ${key}`);
      }
    } catch (error) {
      throw new Error(`Could not load marketplace state: ${error.message}`);
    }
  }

  const origins = new Set(allowedOrigins);
  let workerRunning = false;
  let queueTimer = null;
  const server = http.createServer((request, response) => {
    void handleRequest(request, response).catch((error) => {
      console.error('Marketplace request failed:', error);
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

  function mutateState(mutator) {
    const previousState = state;
    state = JSON.parse(JSON.stringify(state));
    mutator();
    try {
      persistState();
    } catch (error) {
      state = previousState;
      throw error;
    }
  }

  function audit(actor, action, resourceId, details = {}) {
    state.audit.push({
      id: crypto.randomUUID(),
      actor,
      action,
      resourceId,
      details,
      createdAt: new Date(now()).toISOString(),
    });
  }

  function sessionFor(request) {
    return verifySession(readCookie(request, COOKIE_NAME), sessionSecret, now);
  }

  function retryDelay(attempt) {
    const ceiling = Math.min(retryCapMs, retryBaseMs * (2 ** (attempt - 1)));
    const jitter = 1 + ((Math.random() * 2 - 1) * retryJitterRatio);
    return Math.max(0, Math.round(ceiling * jitter));
  }

  function moveToDeadLetter(job, errorMessage) {
    job.status = 'dead_letter';
    job.lastError = errorMessage.slice(0, 500);
    job.failedAt = new Date(now()).toISOString();
    job.nextAttemptAt = null;
    const listing = state.listings.find((item) => item.id === job.payload.listingId);
    if (listing && listing.version === job.payload.listingVersion) listing.status = 'index_failed';
    state.deadLetters.push({
      id: crypto.randomUUID(),
      jobId: job.id,
      payload: job.payload,
      attempts: job.attempt,
      error: job.lastError,
      createdAt: job.failedAt,
      redrivenAt: null,
    });
    audit('listing-index-worker', 'listing.index.dead_lettered', job.id, {
      listingId: job.payload.listingId,
      attempts: job.attempt,
    });
  }

  async function processQueue() {
    while (true) {
      const currentTime = now();
      const job = state.jobs.find((item) => (
        item.status === 'queued'
        || (item.status === 'retry_wait' && item.nextAttemptAt <= currentTime)
      ));
      if (!job) return;
      try {
        mutateState(() => {
          const currentJob = state.jobs.find((item) => item.id === job.id);
          currentJob.status = 'processing';
          currentJob.attempt += 1;
          currentJob.startedAt = new Date(now()).toISOString();
          currentJob.nextAttemptAt = null;
        });
      } catch (error) {
        console.error('Could not persist job attempt:', error);
        return;
      }

      const currentJob = state.jobs.find((item) => item.id === job.id);
      const listing = state.listings.find((item) => item.id === currentJob.payload.listingId);
      try {
        if (!listing || listing.version !== currentJob.payload.listingVersion) {
          throw new Error('Listing version no longer exists');
        }
        const document = await indexListing({ ...listing });
        if (
          !document
          || document.listingId !== listing.id
          || document.listingVersion !== listing.version
          || typeof document.normalizedText !== 'string'
        ) {
          throw new Error('Search indexer returned an invalid document');
        }
        mutateState(() => {
          const completedJob = state.jobs.find((item) => item.id === currentJob.id);
          const currentListing = state.listings.find((item) => item.id === listing.id);
          if (currentListing.version === completedJob.payload.listingVersion) {
            state.searchIndex = state.searchIndex.filter((item) => item.listingId !== listing.id);
            state.searchIndex.push({
              listingId: document.listingId,
              listingVersion: document.listingVersion,
              normalizedText: document.normalizedText,
              indexedAt: document.indexedAt || new Date(now()).toISOString(),
            });
            currentListing.status = 'indexed';
          }
          completedJob.status = 'succeeded';
          completedJob.completedAt = new Date(now()).toISOString();
          completedJob.lastError = null;
          audit('listing-index-worker', 'listing.index.succeeded', completedJob.id, {
            listingId: listing.id,
            listingVersion: listing.version,
          });
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown indexing failure';
        try {
          mutateState(() => {
            const failedJob = state.jobs.find((item) => item.id === currentJob.id);
            failedJob.lastError = message.slice(0, 500);
            if (failedJob.attempt < failedJob.maxAttempts) {
              failedJob.status = 'retry_wait';
              failedJob.nextAttemptAt = now() + retryDelay(failedJob.attempt);
              audit('listing-index-worker', 'listing.index.retry_scheduled', failedJob.id, {
                listingId: failedJob.payload.listingId,
                attempt: failedJob.attempt,
                nextAttemptAt: failedJob.nextAttemptAt,
              });
            } else {
              moveToDeadLetter(failedJob, message);
            }
          });
        } catch (persistError) {
          console.error('Could not persist indexing failure:', persistError);
          return;
        }
      }
    }
  }

  function scheduleQueue() {
    if (workerRunning) return;
    if (queueTimer) {
      clearTimeout(queueTimer);
      queueTimer = null;
    }
    const dueJob = state.jobs.some((item) => (
      item.status === 'queued'
      || (item.status === 'retry_wait' && item.nextAttemptAt <= now())
    ));
    if (dueJob) {
      workerRunning = true;
      setImmediate(() => {
        void processQueue().catch((error) => {
          console.error('Marketplace queue worker failed:', error);
        }).finally(() => {
          workerRunning = false;
          scheduleQueue();
        });
      });
      return;
    }
    const nextRetry = state.jobs
      .filter((item) => item.status === 'retry_wait')
      .reduce((soonest, item) => Math.min(soonest, item.nextAttemptAt), Infinity);
    if (Number.isFinite(nextRetry)) {
      queueTimer = setTimeout(() => {
        queueTimer = null;
        scheduleQueue();
      }, Math.max(0, nextRetry - now()));
    }
  }

  function recoverInterruptedJobs() {
    const processingJobs = state.jobs.filter((item) => item.status === 'processing');
    if (processingJobs.length === 0) return;
    mutateState(() => {
      for (const oldJob of processingJobs) {
        const job = state.jobs.find((item) => item.id === oldJob.id);
        if (job.attempt >= job.maxAttempts) {
          moveToDeadLetter(job, 'Worker stopped during the final attempt');
        } else {
          job.status = 'retry_wait';
          job.lastError = 'Worker restarted during attempt; retry scheduled';
          job.nextAttemptAt = now() + retryDelay(job.attempt);
        }
      }
    });
  }

  function getListing(id) {
    return state.listings.find((item) => item.id === id);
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
      const supplied = Buffer.from(received.body.loginKey);
      const expected = Buffer.from(demoLoginKey);
      if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
        sendJson(response, 401, { error: 'Invalid login' });
        return;
      }
      const token = signSession({
        sub: 'demo-seller-buyer',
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
    if (request.method === 'POST' && url.pathname === '/api/listings') {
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
      const idempotencyKey = request.headers['idempotency-key'];
      if (
        received.invalid
        || !body
        || typeof body.title !== 'string'
        || body.title.trim().length === 0
        || body.title.trim().length > 120
        || typeof body.description !== 'string'
        || body.description.trim().length === 0
        || body.description.trim().length > 2_000
        || !Number.isSafeInteger(body.priceMinor)
        || body.priceMinor < 1
        || !Number.isSafeInteger(body.stock)
        || body.stock < 1
        || body.stock > 10_000
        || !validIdempotencyKey(idempotencyKey)
      ) {
        sendJson(response, 400, {
          error: 'Provide a title, description, positive integer priceMinor/stock, and valid Idempotency-Key',
        });
        return;
      }
      const normalizedBody = {
        title: body.title.trim(),
        description: body.description.trim(),
        priceMinor: body.priceMinor,
        stock: body.stock,
      };
      const scope = `${session.sub}:listing:${idempotencyKey}`;
      const bodyHash = fingerprint(normalizedBody);
      const prior = state.idempotency.find((item) => item.scope === scope);
      if (prior) {
        if (prior.bodyHash !== bodyHash) {
          sendJson(response, 409, { error: 'Idempotency-Key was already used with a different listing payload' });
          return;
        }
        const listing = getListing(prior.resourceId);
        const job = state.jobs.find((item) => item.id === prior.jobId);
        sendJson(response, 200, {
          replayed: true,
          listing: publicListing(listing, state.jobs),
          job: publicJob(job),
        });
        return;
      }

      const listingId = crypto.randomUUID();
      const jobId = crypto.randomUUID();
      const createdAt = new Date(now()).toISOString();
      const listing = {
        id: listingId,
        sellerId: session.sub,
        ...normalizedBody,
        availableStock: normalizedBody.stock,
        version: 1,
        status: 'indexing',
        indexJobId: jobId,
        createdAt,
      };
      const job = {
        id: jobId,
        type: 'listing.search_index',
        status: 'queued',
        payload: {
          listingId,
          listingVersion: listing.version,
          idempotencyKey: `listing:${listingId}:v${listing.version}`,
        },
        attempt: 0,
        maxAttempts,
        nextAttemptAt: null,
        lastError: null,
        redriveCount: 0,
        createdAt,
      };
      try {
        mutateState(() => {
          state.listings.push(listing);
          state.jobs.push(job);
          state.idempotency.push({ scope, bodyHash, resourceId: listingId, jobId });
          audit(session.sub, 'listing.created', listingId, { jobId });
        });
      } catch (error) {
        console.error('Could not persist listing and index job:', error);
        sendJson(response, 500, { error: 'Listing was not accepted; please retry with the same idempotency key' });
        return;
      }
      sendJson(response, 202, {
        replayed: false,
        listing: publicListing(listing, state.jobs),
        job: publicJob(job),
      });
      scheduleQueue();
      return;
    }

    if (request.method === 'GET' && url.pathname === '/api/listings') {
      const listings = state.listings
        .filter((listing) => listing.sellerId === session.sub)
        .map((listing) => publicListing(listing, state.jobs));
      sendJson(response, 200, { listings });
      return;
    }
    if (request.method === 'GET' && url.pathname === '/api/search') {
      const query = (url.searchParams.get('q') || '').trim();
      if (query.length > 120) {
        sendJson(response, 400, { error: 'Search query must be 120 characters or fewer' });
        return;
      }
      const terms = normalizeText(query).split(' ').filter(Boolean);
      const results = state.searchIndex
        .filter((document) => {
          const listing = getListing(document.listingId);
          return listing
            && listing.status === 'indexed'
            && listing.version === document.listingVersion
            && terms.every((term) => document.normalizedText.includes(term));
        })
        .map((document) => {
          const listing = getListing(document.listingId);
          return {
            id: listing.id,
            title: listing.title,
            description: listing.description,
            priceMinor: listing.priceMinor,
            availableStock: listing.availableStock,
          };
        });
      sendJson(response, 200, {
        results,
        indexingCount: state.listings.filter((item) => item.status === 'indexing').length,
      });
      return;
    }
    const jobMatch = url.pathname.match(/^\/api\/jobs\/([0-9a-f-]{36})$/);
    if (request.method === 'GET' && jobMatch) {
      const job = state.jobs.find((item) => item.id === jobMatch[1]);
      if (!job) {
        sendJson(response, 404, { error: 'Job not found' });
        return;
      }
      sendJson(response, 200, { job: publicJob(job) });
      return;
    }
    if (request.method === 'GET' && url.pathname === '/api/dead-letters') {
      sendJson(response, 200, { deadLetters: state.deadLetters });
      return;
    }
    const redriveMatch = url.pathname.match(/^\/api\/jobs\/([0-9a-f-]{36})\/redrive$/);
    if (request.method === 'POST' && redriveMatch) {
      if (!originAllowed) {
        sendJson(response, 403, { error: 'Origin not allowed' });
        return;
      }
      const job = state.jobs.find((item) => item.id === redriveMatch[1]);
      if (!job) {
        sendJson(response, 404, { error: 'Job not found' });
        return;
      }
      if (job.status !== 'dead_letter') {
        sendJson(response, 409, { error: 'Only dead-lettered jobs can be redriven' });
        return;
      }
      try {
        mutateState(() => {
          const deadLetter = [...state.deadLetters].reverse()
            .find((item) => item.jobId === job.id && item.redrivenAt === null);
          const currentJob = state.jobs.find((item) => item.id === job.id);
          currentJob.status = 'queued';
          currentJob.attempt = 0;
          currentJob.lastError = null;
          currentJob.nextAttemptAt = null;
          currentJob.redriveCount += 1;
          const listing = getListing(currentJob.payload.listingId);
          if (listing) listing.status = 'indexing';
          if (deadLetter) deadLetter.redrivenAt = new Date(now()).toISOString();
          audit(session.sub, 'listing.index.redriven', currentJob.id, {
            listingId: currentJob.payload.listingId,
          });
        });
      } catch (error) {
        console.error('Could not persist dead-letter redrive:', error);
        sendJson(response, 500, { error: 'Job could not be redriven; please retry' });
        return;
      }
      sendJson(response, 202, { job: publicJob(state.jobs.find((item) => item.id === job.id)) });
      scheduleQueue();
      return;
    }

    if (request.method === 'POST' && url.pathname === '/api/orders') {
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
      const idempotencyKey = request.headers['idempotency-key'];
      if (
        received.invalid
        || !body
        || typeof body.listingId !== 'string'
        || !Number.isSafeInteger(body.quantity)
        || body.quantity < 1
        || body.quantity > 100
        || !validIdempotencyKey(idempotencyKey)
      ) {
        sendJson(response, 400, { error: 'Provide a listingId, quantity from 1 to 100, and valid Idempotency-Key' });
        return;
      }
      const normalizedBody = { listingId: body.listingId, quantity: body.quantity };
      const scope = `${session.sub}:order:${idempotencyKey}`;
      const bodyHash = fingerprint(normalizedBody);
      const prior = state.idempotency.find((item) => item.scope === scope);
      if (prior) {
        if (prior.bodyHash !== bodyHash) {
          sendJson(response, 409, { error: 'Idempotency-Key was already used with a different order payload' });
          return;
        }
        sendJson(response, 200, {
          replayed: true,
          order: state.orders.find((item) => item.id === prior.resourceId),
        });
        return;
      }
      const listing = getListing(body.listingId);
      if (!listing || listing.status !== 'indexed') {
        sendJson(response, 409, { error: 'Listing is not available for ordering until search indexing completes' });
        return;
      }
      if (listing.availableStock < body.quantity) {
        sendJson(response, 409, { error: 'Insufficient stock' });
        return;
      }
      const order = {
        id: crypto.randomUUID(),
        buyerId: session.sub,
        sellerId: listing.sellerId,
        listingId: listing.id,
        listingTitle: listing.title,
        quantity: body.quantity,
        unitPriceMinor: listing.priceMinor,
        status: 'placed',
        createdAt: new Date(now()).toISOString(),
        updatedAt: new Date(now()).toISOString(),
      };
      try {
        mutateState(() => {
          const currentListing = getListing(listing.id);
          currentListing.availableStock -= order.quantity;
          state.orders.push(order);
          state.idempotency.push({ scope, bodyHash, resourceId: order.id });
          audit(session.sub, 'order.placed', order.id, {
            listingId: listing.id,
            quantity: order.quantity,
          });
        });
      } catch (error) {
        console.error('Could not persist order and stock reservation:', error);
        sendJson(response, 500, { error: 'Order was not placed; please retry with the same idempotency key' });
        return;
      }
      sendJson(response, 201, { replayed: false, order });
      return;
    }
    if (request.method === 'GET' && url.pathname === '/api/orders') {
      sendJson(response, 200, {
        orders: state.orders.filter((order) => order.buyerId === session.sub || order.sellerId === session.sub),
      });
      return;
    }
    const orderStatusMatch = url.pathname.match(/^\/api\/orders\/([0-9a-f-]{36})\/status$/);
    if (request.method === 'POST' && orderStatusMatch) {
      if (!originAllowed) {
        sendJson(response, 403, { error: 'Origin not allowed' });
        return;
      }
      const received = await readJson(request);
      if (received.tooLarge) {
        sendJson(response, 413, { error: 'Request exceeds the 64 KB limit' });
        return;
      }
      const order = state.orders.find((item) => item.id === orderStatusMatch[1]);
      if (!order) {
        sendJson(response, 404, { error: 'Order not found' });
        return;
      }
      const transitions = {
        placed: ['seller_accepted', 'cancelled'],
        seller_accepted: ['shipped', 'cancelled'],
        shipped: ['delivered'],
        delivered: [],
        cancelled: [],
      };
      if (received.invalid || !received.body || !transitions[order.status].includes(received.body.status)) {
        sendJson(response, 409, {
          error: `Invalid order transition from ${order.status}`,
          allowed: transitions[order.status],
        });
        return;
      }
      try {
        mutateState(() => {
          const currentOrder = state.orders.find((item) => item.id === order.id);
          currentOrder.status = received.body.status;
          currentOrder.updatedAt = new Date(now()).toISOString();
          if (currentOrder.status === 'cancelled') {
            const listing = getListing(currentOrder.listingId);
            if (listing) listing.availableStock += currentOrder.quantity;
          }
          audit(session.sub, `order.${currentOrder.status}`, currentOrder.id, {});
        });
      } catch (error) {
        console.error('Could not persist order transition:', error);
        sendJson(response, 500, { error: 'Order status was not changed; please retry' });
        return;
      }
      sendJson(response, 200, { order: state.orders.find((item) => item.id === order.id) });
      return;
    }

    if (request.method === 'GET' && url.pathname === '/api/audit') {
      sendJson(response, 200, { events: state.audit });
      return;
    }
    sendJson(response, 404, { error: 'Not found' });
  }

  recoverInterruptedJobs();
  scheduleQueue();
  server.on('close', () => {
    if (queueTimer) clearTimeout(queueTimer);
    queueTimer = null;
  });
  return { server };
}

if (require.main === module) {
  const app = createMarketplaceApp({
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
    console.log(`Marketplace demo listening on http://localhost:${port}`);
  });
}

module.exports = { createMarketplaceApp };
