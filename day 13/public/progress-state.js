(function exposeProgressState(root, factory) {
  const progressState = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = progressState;
  } else {
    root.ProgressState = progressState;
  }
}(globalThis, function createProgressStateModule() {
  const MAX_REMEMBERED_EVENT_IDS = 256;

  function create(campaignId) {
    return {
      campaignId,
      latestSequence: null,
      progress: null,
      eventIds: new Set(),
      eventIdOrder: [],
    };
  }

  function validProgress(message) {
    return Number.isSafeInteger(message.sequence)
      && message.sequence >= 0
      && Number.isSafeInteger(message.raisedAmountMinor)
      && message.raisedAmountMinor >= 0
      && Number.isSafeInteger(message.goalAmountMinor)
      && message.goalAmountMinor > 0
      && Number.isSafeInteger(message.donorCount)
      && message.donorCount >= 0
      && typeof message.currency === 'string'
      && typeof message.updatedAt === 'string';
  }

  function rememberEventId(state, eventId) {
    state.eventIds.add(eventId);
    state.eventIdOrder.push(eventId);
    if (state.eventIdOrder.length > MAX_REMEMBERED_EVENT_IDS) {
      state.eventIds.delete(state.eventIdOrder.shift());
    }
  }

  function apply(state, message) {
    if (
      !message
      || message.campaignId !== state.campaignId
      || !validProgress(message)
    ) {
      return 'invalid';
    }

    if (message.type === 'campaign.progress.snapshot') {
      if (state.latestSequence !== null && message.sequence < state.latestSequence) {
        return 'ignored';
      }
      state.latestSequence = message.sequence;
      state.progress = message;
      return 'snapshot';
    }

    if (
      message.type !== 'campaign.progress.updated'
      || typeof message.eventId !== 'string'
      || message.eventId.length === 0
    ) {
      return 'invalid';
    }
    if (state.eventIds.has(message.eventId) || message.sequence <= state.latestSequence) {
      return 'ignored';
    }
    if (state.latestSequence === null || message.sequence !== state.latestSequence + 1) {
      return 'resync';
    }

    rememberEventId(state, message.eventId);
    state.latestSequence = message.sequence;
    state.progress = message;
    return 'update';
  }

  return { create, apply };
}));
