(() => {
  const loginPanel = document.querySelector('#login-panel');
  const marketplacePanel = document.querySelector('#marketplace-panel');
  const loginStatus = document.querySelector('#login-status');
  const marketplaceStatus = document.querySelector('#marketplace-status');
  const listingList = document.querySelector('#listing-list');
  const searchResults = document.querySelector('#search-results');
  const orderList = document.querySelector('#order-list');
  const deadLetterList = document.querySelector('#dead-letter-list');
  let listingIdempotencyKey = crypto.randomUUID();
  const orderIdempotencyKeys = new Map();
  let refreshTimer = null;

  async function request(url, options = {}) {
    const response = await fetch(url, {
      credentials: 'same-origin',
      ...options,
    });
    const result = await response.json();
    if (!response.ok) {
      const error = new Error(result.error || 'Request failed');
      error.status = response.status;
      throw error;
    }
    return result;
  }

  function showMarketplace() {
    loginPanel.hidden = true;
    marketplacePanel.hidden = false;
  }

  function addText(parent, tag, text, className = '') {
    const element = document.createElement(tag);
    element.textContent = text;
    if (className) element.className = className;
    parent.append(element);
    return element;
  }

  function renderListings(listings) {
    listingList.replaceChildren();
    for (const listing of listings) {
      const card = document.createElement('article');
      card.className = 'card';
      addText(card, 'h3', listing.title);
      addText(card, 'p', `${listing.status.replaceAll('_', ' ')} · ${listing.availableStock} available · $${(listing.priceMinor / 100).toFixed(2)}`);
      if (listing.job) {
        const job = listing.job;
        if (job.status === 'retry_wait') {
          addText(card, 'p', `Search indexing is retrying (attempt ${job.attempt}/${job.maxAttempts}); next attempt ${new Date(job.nextAttemptAt).toLocaleTimeString()}.`, 'muted');
        } else if (job.status === 'dead_letter') {
          addText(card, 'p', `Indexing stopped after ${job.attempt} attempts: ${job.lastError}`, 'muted');
          const redrive = document.createElement('button');
          redrive.type = 'button';
          redrive.textContent = 'Redrive indexing job';
          redrive.addEventListener('click', async () => {
            try {
              await request(`/api/jobs/${job.id}/redrive`, { method: 'POST' });
              await refreshMarketplace();
            } catch (error) {
              marketplaceStatus.textContent = error.message;
            }
          });
          card.append(redrive);
        } else if (job.status === 'queued' || job.status === 'processing') {
          addText(card, 'p', `Search indexing ${job.status} (attempt ${job.attempt}/${job.maxAttempts || 3}).`, 'muted');
        }
      }
      addText(card, 'p', listing.description);
      listingList.append(card);
    }
  }

  async function placeOrder(listing) {
    if (!orderIdempotencyKeys.has(listing.id)) {
      orderIdempotencyKeys.set(listing.id, crypto.randomUUID());
    }
    const key = orderIdempotencyKeys.get(listing.id);
    try {
      await request('/api/orders', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'Idempotency-Key': key,
        },
        body: JSON.stringify({ listingId: listing.id, quantity: 1 }),
      });
      orderIdempotencyKeys.delete(listing.id);
      marketplaceStatus.textContent = 'Order placed and stock reserved.';
      await refreshMarketplace();
    } catch (error) {
      marketplaceStatus.textContent = error.message;
    }
  }

  function renderSearchResults(results, indexingCount) {
    searchResults.replaceChildren();
    document.querySelector('#search-status').textContent = indexingCount > 0
      ? `${indexingCount} listing(s) are still being indexed and are not searchable yet.`
      : `${results.length} indexed listing(s) found.`;
    for (const listing of results) {
      const card = document.createElement('article');
      card.className = 'card';
      addText(card, 'h3', listing.title);
      addText(card, 'p', listing.description);
      addText(card, 'p', `$${(listing.priceMinor / 100).toFixed(2)} · ${listing.availableStock} available`);
      const buy = document.createElement('button');
      buy.type = 'button';
      buy.textContent = listing.availableStock > 0 ? 'Place order (1)' : 'Sold out';
      buy.disabled = listing.availableStock < 1;
      buy.addEventListener('click', () => void placeOrder(listing));
      card.append(buy);
      searchResults.append(card);
    }
  }

  function nextOrderStatus(status) {
    return {
      placed: 'seller_accepted',
      seller_accepted: 'shipped',
      shipped: 'delivered',
    }[status] || null;
  }

  async function updateOrder(order, status) {
    try {
      await request(`/api/orders/${order.id}/status`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status }),
      });
      await refreshMarketplace();
    } catch (error) {
      marketplaceStatus.textContent = error.message;
    }
  }

  function renderOrders(orders) {
    orderList.replaceChildren();
    for (const order of orders) {
      const card = document.createElement('article');
      card.className = 'card';
      addText(card, 'h3', order.listingTitle);
      addText(card, 'p', `${order.quantity} item(s) · ${order.status.replaceAll('_', ' ')} · Order ${order.id.slice(0, 8)}`);
      const next = nextOrderStatus(order.status);
      if (next) {
        const advance = document.createElement('button');
        advance.type = 'button';
        advance.textContent = `Mark ${next.replaceAll('_', ' ')}`;
        advance.addEventListener('click', () => void updateOrder(order, next));
        card.append(advance);
      }
      if (order.status === 'placed' || order.status === 'seller_accepted') {
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.textContent = 'Cancel order';
        cancel.addEventListener('click', () => void updateOrder(order, 'cancelled'));
        card.append(cancel);
      }
      orderList.append(card);
    }
  }

  function renderDeadLetters(deadLetters) {
    deadLetterList.replaceChildren();
    for (const deadLetter of deadLetters) {
      const card = document.createElement('article');
      card.className = 'card';
      addText(card, 'p', `Job ${deadLetter.jobId.slice(0, 8)} · ${deadLetter.attempts} attempts · ${deadLetter.redrivenAt ? 'redriven' : 'awaiting redrive'}`);
      addText(card, 'p', deadLetter.error);
      deadLetterList.append(card);
    }
    if (deadLetters.length === 0) addText(deadLetterList, 'p', 'No dead-lettered jobs.');
  }

  async function refreshMarketplace() {
    const query = document.querySelector('#query').value;
    const [listingsResponse, searchResponse, ordersResponse, deadLettersResponse] = await Promise.all([
      request('/api/listings'),
      request(`/api/search?q=${encodeURIComponent(query)}`),
      request('/api/orders'),
      request('/api/dead-letters'),
    ]);
    renderListings(listingsResponse.listings);
    renderSearchResults(searchResponse.results, searchResponse.indexingCount);
    renderOrders(ordersResponse.orders);
    renderDeadLetters(deadLettersResponse.deadLetters);

    const hasPending = listingsResponse.listings.some((listing) => (
      listing.job && ['queued', 'processing', 'retry_wait'].includes(listing.job.status)
    ));
    if (hasPending && !refreshTimer) {
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        void refreshMarketplace().catch((error) => {
          marketplaceStatus.textContent = error.message;
        });
      }, 500);
    } else if (!hasPending && refreshTimer) {
      clearTimeout(refreshTimer);
      refreshTimer = null;
    }
  }

  document.querySelector('#login-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    loginStatus.textContent = '';
    try {
      await request('/api/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ loginKey: document.querySelector('#login-key').value }),
      });
      showMarketplace();
      await refreshMarketplace();
    } catch (error) {
      loginStatus.textContent = error.message;
    }
  });

  document.querySelector('#listing-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    marketplaceStatus.textContent = '';
    try {
      const response = await request('/api/listings', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'Idempotency-Key': listingIdempotencyKey,
        },
        body: JSON.stringify({
          title: document.querySelector('#title').value,
          description: document.querySelector('#description').value,
          priceMinor: Number(document.querySelector('#price-minor').value),
          stock: Number(document.querySelector('#stock').value),
        }),
      });
      listingIdempotencyKey = crypto.randomUUID();
      marketplaceStatus.textContent = `Listing accepted. Search indexing is ${response.job.status}; it will become searchable when indexed.`;
      await refreshMarketplace();
    } catch (error) {
      marketplaceStatus.textContent = error.message;
    }
  });

  document.querySelector('#search-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    try {
      await refreshMarketplace();
    } catch (error) {
      marketplaceStatus.textContent = error.message;
    }
  });

  request('/api/listings').then(async () => {
    showMarketplace();
    await refreshMarketplace();
  }).catch((error) => {
    if (error.status !== 401) loginStatus.textContent = error.message;
  });
})();
