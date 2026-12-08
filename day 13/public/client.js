(() => {
  const CAMPAIGN_ID = 'spring-relief';
  const state = ProgressState.create(CAMPAIGN_ID);
  const loginPanel = document.querySelector('#login-panel');
  const campaignPanel = document.querySelector('#campaign-panel');
  const loginError = document.querySelector('#login-error');
  const donationError = document.querySelector('#donation-error');
  const statusElement = document.querySelector('#connection-status');
  let socket;
  let reconnectDelay = 500;
  let reconnectTimer;
  let recovering = false;

  function setStatus(text, stale) {
    statusElement.textContent = stale ? `${text} — progress may be stale` : text;
  }

  function renderProgress(progress) {
    const raised = progress.raisedAmountMinor / 100;
    const goal = progress.goalAmountMinor / 100;
    const percent = Math.min(100, Math.floor((progress.raisedAmountMinor / progress.goalAmountMinor) * 100));
    document.querySelector('#amounts').textContent =
      `${progress.currency} ${raised.toLocaleString()} raised of ${goal.toLocaleString()} (${percent}%)`;
    document.querySelector('#campaign-progress').value = percent;
    document.querySelector('#donor-count').textContent = `${progress.donorCount} donors`;
    document.querySelector('#last-updated').textContent =
      `Last updated ${new Date(progress.updatedAt).toLocaleString()}`;
  }

  function acceptMessage(message) {
    const result = ProgressState.apply(state, message);
    if (result === 'snapshot' || result === 'update') {
      recovering = false;
      renderProgress(state.progress);
      setStatus('Live', false);
    } else if (result === 'resync' && !recovering && socket?.readyState === WebSocket.OPEN) {
      recovering = true;
      setStatus('Resynchronizing', true);
      socket.send(JSON.stringify({
        type: 'campaign.progress.subscribe',
        campaignId: CAMPAIGN_ID,
      }));
    }
  }

  function scheduleReconnect() {
    clearTimeout(reconnectTimer);
    const delay = Math.round(reconnectDelay * (0.8 + Math.random() * 0.4));
    reconnectDelay = Math.min(30_000, reconnectDelay * 2);
    reconnectTimer = setTimeout(connect, delay);
  }

  function connect() {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    socket = new WebSocket(`${protocol}//${window.location.host}/ws`);
    setStatus('Connecting', true);

    socket.addEventListener('open', () => {
      reconnectDelay = 500;
      const subscription = {
        type: 'campaign.progress.subscribe',
        campaignId: CAMPAIGN_ID,
      };
      if (state.latestSequence !== null) subscription.afterSequence = state.latestSequence;
      socket.send(JSON.stringify(subscription));
    });
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.type === 'campaign.error') {
        setStatus('Subscription unavailable', true);
        return;
      }
      acceptMessage(message);
    });
    socket.addEventListener('close', () => {
      setStatus('Disconnected', true);
      scheduleReconnect();
    });
    socket.addEventListener('error', () => socket.close());
  }

  async function request(url, options = {}) {
    const response = await fetch(url, {
      credentials: 'same-origin',
      ...options,
      headers: {
        'content-type': 'application/json',
        ...options.headers,
      },
    });
    const body = await response.json();
    if (!response.ok) throw new Error(body.error || 'Request failed');
    return body;
  }

  document.querySelector('#login-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    loginError.textContent = '';
    try {
      const loginKey = document.querySelector('#login-key').value;
      await request('/api/session', {
        method: 'POST',
        body: JSON.stringify({ loginKey }),
      });
      const snapshot = await request(`/api/campaigns/${CAMPAIGN_ID}`);
      ProgressState.apply(state, snapshot);
      renderProgress(state.progress);
      loginPanel.hidden = true;
      campaignPanel.hidden = false;
      connect();
    } catch (error) {
      loginError.textContent = error.message;
    }
  });

  document.querySelector('#donation-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    donationError.textContent = '';
    const amount = Number(document.querySelector('#donation-amount').value);
    if (!Number.isSafeInteger(amount) || amount <= 0) {
      donationError.textContent = 'Enter a positive whole-dollar amount.';
      return;
    }
    try {
      const snapshot = await request(`/api/campaigns/${CAMPAIGN_ID}/donations`, {
        method: 'POST',
        body: JSON.stringify({ amountMinor: amount * 100 }),
      });
      acceptMessage(snapshot);
    } catch (error) {
      donationError.textContent = error.message;
    }
  });
})();
