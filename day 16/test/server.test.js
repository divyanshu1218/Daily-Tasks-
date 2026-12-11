'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createMarketplaceApp } = require('../server');

const ORIGIN = 'http://localhost:3000';
const SECRET = 'day-16-test-session-secret';
const LOGIN_KEY = 'test-marketplace-key';
const COOKIE = `marketplace_session=${signSession({
  sub: 'demo-seller-buyer',
  exp: Math.floor(Date.now() / 1000) + 60,
})}`;

function signSession(claims) {
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const signature = crypto.createHmac('sha256', SECRET).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

async function startApp(storageDir, options = {}) {
  const app = createMarketplaceApp({
    sessionSecret: SECRET,
    demoLoginKey: LOGIN_KEY,
    allowedOrigins: [ORIGIN],
    storageDir,
    retryBaseMs: 20,
    retryCapMs: 20,
    retryJitterRatio: 0,
    ...options,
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

async function waitForJob(baseUrl, jobId, expectedStatus, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const response = await fetch(`${baseUrl}/api/jobs/${jobId}`, {
      headers: { Cookie: COOKIE },
    });
    const { job } = await response.json();
    if (job.status === expectedStatus) return job;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Job ${jobId} did not reach ${expectedStatus}`);
}

async function createListing(baseUrl, key, overrides = {}) {
  return fetch(`${baseUrl}/api/listings`, {
    method: 'POST',
    headers: {
      Cookie: COOKIE,
      Origin: ORIGIN,
      'content-type': 'application/json',
      'Idempotency-Key': key,
    },
    body: JSON.stringify({
      title: 'Handmade ceramic mug',
      description: 'Blue glazed coffee cup, made locally.',
      priceMinor: 1299,
      stock: 2,
      ...overrides,
    }),
  });
}

async function placeOrder(baseUrl, key, listingId, quantity = 1) {
  return fetch(`${baseUrl}/api/orders`, {
    method: 'POST',
    headers: {
      Cookie: COOKIE,
      Origin: ORIGIN,
      'content-type': 'application/json',
      'Idempotency-Key': key,
    },
    body: JSON.stringify({ listingId, quantity }),
  });
}

test('shows listings as indexing, then searchable; idempotently reserves stock and advances an order', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'day-16-marketplace-'));
  const storageDir = path.join(directory, 'private');
  let releaseIndexer;
  let signalIndexerStarted;
  const indexerStarted = new Promise((resolve) => {
    signalIndexerStarted = resolve;
  });
  const indexerGate = new Promise((resolve) => {
    releaseIndexer = resolve;
  });
  const app = await startApp(storageDir, {
    indexListing: async (listing) => {
      signalIndexerStarted();
      await indexerGate;
      return {
        listingId: listing.id,
        listingVersion: listing.version,
        normalizedText: `${listing.title} ${listing.description}`.toLowerCase(),
        indexedAt: new Date().toISOString(),
      };
    },
  });
  t.after(async () => {
    releaseIndexer();
    await app.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  assert.equal((await fetch(`${app.baseUrl}/api/listings`)).status, 401);
  const home = await fetch(`${app.baseUrl}/`);
  assert.equal(home.status, 200);
  assert.match(await home.text(), /Local marketplace/);
  const client = await fetch(`${app.baseUrl}/client.js`);
  assert.equal(client.status, 200);
  assert.match(await client.text(), /\/api\/listings/);
  const login = await fetch(`${app.baseUrl}/api/session`, {
    method: 'POST',
    headers: { Origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ loginKey: LOGIN_KEY }),
  });
  assert.equal(login.status, 200);
  assert.match(login.headers.get('set-cookie'), /HttpOnly/);

  const created = await createListing(app.baseUrl, 'listing-demo-key-1');
  assert.equal(created.status, 202);
  const { listing, job } = await created.json();
  assert.equal(listing.status, 'indexing');
  assert.equal(job.status, 'queued');
  assert.deepEqual(job.payload, {
    listingId: listing.id,
    listingVersion: 1,
    idempotencyKey: `listing:${listing.id}:v1`,
  });
  await indexerStarted;

  const processing = await fetch(`${app.baseUrl}/api/jobs/${job.id}`, {
    headers: { Cookie: COOKIE },
  });
  assert.equal((await processing.json()).job.status, 'processing');
  const hiddenFromSearch = await fetch(`${app.baseUrl}/api/search?q=ceramic`, {
    headers: { Cookie: COOKIE },
  });
  assert.deepEqual(await hiddenFromSearch.json(), { results: [], indexingCount: 1 });
  const prematureOrder = await placeOrder(app.baseUrl, 'order-demo-key-1', listing.id);
  assert.equal(prematureOrder.status, 409);

  const replay = await createListing(app.baseUrl, 'listing-demo-key-1');
  assert.equal(replay.status, 200);
  const replayBody = await replay.json();
  assert.equal(replayBody.replayed, true);
  assert.equal(replayBody.listing.id, listing.id);
  assert.equal(replayBody.job.id, job.id);
  const conflictingReplay = await createListing(app.baseUrl, 'listing-demo-key-1', { stock: 3 });
  assert.equal(conflictingReplay.status, 409);

  releaseIndexer();
  const succeeded = await waitForJob(app.baseUrl, job.id, 'succeeded');
  assert.equal(succeeded.attempt, 1);
  const visibleInSearch = await fetch(`${app.baseUrl}/api/search?q=ceramic+blue`, {
    headers: { Cookie: COOKIE },
  });
  const search = await visibleInSearch.json();
  assert.equal(search.results.length, 1);
  assert.equal(search.results[0].id, listing.id);

  const placed = await placeOrder(app.baseUrl, 'order-demo-key-1', listing.id);
  assert.equal(placed.status, 201);
  const order = (await placed.json()).order;
  assert.equal(order.status, 'placed');
  const duplicateOrder = await placeOrder(app.baseUrl, 'order-demo-key-1', listing.id);
  assert.equal(duplicateOrder.status, 200);
  assert.equal((await duplicateOrder.json()).order.id, order.id);
  const listingAfterReplay = await fetch(`${app.baseUrl}/api/listings`, {
    headers: { Cookie: COOKIE },
  });
  assert.equal((await listingAfterReplay.json()).listings[0].availableStock, 1);
  assert.equal((await placeOrder(app.baseUrl, 'order-demo-key-1', listing.id, 2)).status, 409);

  const invalidTransition = await fetch(`${app.baseUrl}/api/orders/${order.id}/status`, {
    method: 'POST',
    headers: { Cookie: COOKIE, Origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'shipped' }),
  });
  assert.equal(invalidTransition.status, 409);
  const cancel = await fetch(`${app.baseUrl}/api/orders/${order.id}/status`, {
    method: 'POST',
    headers: { Cookie: COOKIE, Origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'cancelled' }),
  });
  assert.equal((await cancel.json()).order.status, 'cancelled');

  const secondOrderResponse = await placeOrder(app.baseUrl, 'order-demo-key-2', listing.id);
  const secondOrder = (await secondOrderResponse.json()).order;
  for (const status of ['seller_accepted', 'shipped', 'delivered']) {
    const transition = await fetch(`${app.baseUrl}/api/orders/${secondOrder.id}/status`, {
      method: 'POST',
      headers: { Cookie: COOKIE, Origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ status }),
    });
    assert.equal(transition.status, 200);
    assert.equal((await transition.json()).order.status, status);
  }

  const cancelledStock = await fetch(`${app.baseUrl}/api/listings`, {
    headers: { Cookie: COOKIE },
  });
  assert.equal((await cancelledStock.json()).listings[0].availableStock, 1);
});

test('retries with backoff, dead-letters after the limit, and supports explicit redrive', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'day-16-retries-'));
  let calls = 0;
  let fail = true;
  const app = await startApp(path.join(directory, 'private'), {
    maxAttempts: 2,
    retryBaseMs: 500,
    retryCapMs: 500,
    indexListing: async (listing) => {
      calls += 1;
      if (fail) throw new Error('Search index temporarily unavailable');
      return {
        listingId: listing.id,
        listingVersion: listing.version,
        normalizedText: `${listing.title} ${listing.description}`.toLowerCase(),
      };
    },
  });
  t.after(async () => {
    await app.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const accepted = await createListing(app.baseUrl, 'retry-demo-key-1');
  const { listing, job: queuedJob } = await accepted.json();
  const retryWait = await waitForJob(app.baseUrl, queuedJob.id, 'retry_wait');
  assert.equal(retryWait.attempt, 1);
  assert.equal(retryWait.lastError, 'Search index temporarily unavailable');
  assert.ok(retryWait.nextAttemptAt > Date.now());

  const deadLetterJob = await waitForJob(app.baseUrl, queuedJob.id, 'dead_letter');
  assert.equal(deadLetterJob.attempt, 2);
  assert.equal(calls, 2);
  const failedListings = await fetch(`${app.baseUrl}/api/listings`, {
    headers: { Cookie: COOKIE },
  });
  assert.equal((await failedListings.json()).listings[0].status, 'index_failed');
  const search = await fetch(`${app.baseUrl}/api/search?q=handmade`, {
    headers: { Cookie: COOKIE },
  });
  assert.equal((await search.json()).results.length, 0);

  const deadLettersResponse = await fetch(`${app.baseUrl}/api/dead-letters`, {
    headers: { Cookie: COOKIE },
  });
  const { deadLetters } = await deadLettersResponse.json();
  assert.equal(deadLetters.length, 1);
  assert.equal(deadLetters[0].jobId, queuedJob.id);
  assert.equal(deadLetters[0].attempts, 2);

  fail = false;
  const redrive = await fetch(`${app.baseUrl}/api/jobs/${queuedJob.id}/redrive`, {
    method: 'POST',
    headers: { Cookie: COOKIE, Origin: ORIGIN },
  });
  assert.equal(redrive.status, 202);
  assert.equal((await redrive.json()).job.status, 'queued');
  const redrivenSuccess = await waitForJob(app.baseUrl, queuedJob.id, 'succeeded');
  assert.equal(redrivenSuccess.redriveCount, 1);
  assert.equal(calls, 3);

  const updatedDeadLetters = await (await fetch(`${app.baseUrl}/api/dead-letters`, {
    headers: { Cookie: COOKIE },
  })).json();
  assert.ok(updatedDeadLetters.deadLetters[0].redrivenAt);
  const indexedSearch = await (await fetch(`${app.baseUrl}/api/search?q=handmade`, {
    headers: { Cookie: COOKIE },
  })).json();
  assert.equal(indexedSearch.results[0].id, listing.id);
});

test('validates listing input and origins, then recovers persisted work without duplicate search entries', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'day-16-recovery-'));
  const storageDir = path.join(directory, 'private');
  let app = await startApp(storageDir);
  t.after(async () => {
    if (app) await app.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const invalid = await createListing(app.baseUrl, 'invalid-listing-key', { priceMinor: -1 });
  assert.equal(invalid.status, 400);
  const crossOrigin = await fetch(`${app.baseUrl}/api/listings`, {
    method: 'POST',
    headers: {
      Cookie: COOKIE,
      Origin: 'https://other.example',
      'content-type': 'application/json',
      'Idempotency-Key': 'cross-origin-key',
    },
    body: JSON.stringify({
      title: 'Example item',
      description: 'Description',
      priceMinor: 100,
      stock: 1,
    }),
  });
  assert.equal(crossOrigin.status, 403);
  assert.deepEqual(fs.readdirSync(storageDir), []);

  const accepted = await createListing(app.baseUrl, 'recover-listing-key-1');
  const { listing, job } = await accepted.json();
  await waitForJob(app.baseUrl, job.id, 'succeeded');
  await app.close();

  const persisted = JSON.parse(fs.readFileSync(path.join(storageDir, 'marketplace.json'), 'utf8'));
  const savedJob = persisted.jobs.find((item) => item.id === job.id);
  savedJob.status = 'processing';
  persisted.listings.find((item) => item.id === listing.id).status = 'indexing';
  persisted.searchIndex = [];
  fs.writeFileSync(path.join(storageDir, 'marketplace.json'), JSON.stringify(persisted));
  app = await startApp(storageDir);

  const recoveredJob = await waitForJob(app.baseUrl, job.id, 'succeeded');
  assert.equal(recoveredJob.attempt, 2);
  const search = await fetch(`${app.baseUrl}/api/search?q=handmade`, {
    headers: { Cookie: COOKIE },
  });
  const { results } = await search.json();
  assert.equal(results.length, 1);
  assert.equal(results[0].id, listing.id);
  assert.equal(fs.statSync(path.join(storageDir, 'marketplace.json')).mode & 0o777, 0o600);
});
