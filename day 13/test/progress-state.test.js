'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ProgressState = require('../public/progress-state');

function progress(type, sequence, overrides = {}) {
  return {
    type,
    eventId: type === 'campaign.progress.updated' ? `evt-${sequence}` : undefined,
    campaignId: 'spring-relief',
    sequence,
    raisedAmountMinor: 1000 + sequence * 100,
    goalAmountMinor: 10000,
    donorCount: 10 + sequence,
    currency: 'USD',
    updatedAt: '2026-12-08T00:00:00.000Z',
    ...overrides,
  };
}

test('applies ordered progress once and ignores duplicate or old events', () => {
  const state = ProgressState.create('spring-relief');
  assert.equal(ProgressState.apply(state, progress('campaign.progress.snapshot', 4)), 'snapshot');

  const event = progress('campaign.progress.updated', 5);
  assert.equal(ProgressState.apply(state, event), 'update');
  assert.equal(ProgressState.apply(state, event), 'ignored');
  assert.equal(
    ProgressState.apply(state, progress('campaign.progress.updated', 4, { eventId: 'old-event' })),
    'ignored',
  );
  assert.equal(state.latestSequence, 5);
  assert.equal(state.progress.raisedAmountMinor, 1500);
});

test('requests a fresh snapshot on a sequence gap without applying the event', () => {
  const state = ProgressState.create('spring-relief');
  ProgressState.apply(state, progress('campaign.progress.snapshot', 2));

  assert.equal(ProgressState.apply(state, progress('campaign.progress.updated', 4)), 'resync');
  assert.equal(state.latestSequence, 2);
  assert.equal(state.progress.raisedAmountMinor, 1200);
  assert.equal(ProgressState.apply(state, progress('campaign.progress.snapshot', 4)), 'snapshot');
  assert.equal(state.latestSequence, 4);
});

test('ignores stale snapshots and rejects malformed or cross-campaign messages', () => {
  const state = ProgressState.create('spring-relief');
  ProgressState.apply(state, progress('campaign.progress.snapshot', 3));

  assert.equal(ProgressState.apply(state, progress('campaign.progress.snapshot', 2)), 'ignored');
  assert.equal(
    ProgressState.apply(state, progress('campaign.progress.snapshot', 4, { campaignId: 'other' })),
    'invalid',
  );
  assert.equal(
    ProgressState.apply(state, progress('campaign.progress.snapshot', -1)),
    'invalid',
  );
  assert.equal(state.latestSequence, 3);
});
