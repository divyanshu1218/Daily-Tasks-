(() => {
  const loginPanel = document.querySelector('#login-panel');
  const analyticsPanel = document.querySelector('#analytics-panel');
  const loginStatus = document.querySelector('#login-status');
  const uploadStatus = document.querySelector('#upload-status');
  const metricsPanel = document.querySelector('#metrics');
  const uploadList = document.querySelector('#upload-list');
  const MAX_UPLOAD_BYTES = 1_000_000;

  async function request(url, options = {}) {
    const response = await fetch(url, {
      credentials: 'same-origin',
      ...options,
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Request failed');
    return result;
  }

  function renderMetrics(upload) {
    const { metrics } = upload;
    document.querySelector('#sales-total').textContent =
      (metrics.revenueMinor / 100).toLocaleString(undefined, { style: 'currency', currency: 'USD' });
    document.querySelector('#visitor-total').textContent = metrics.visitors.toLocaleString();
    document.querySelector('#order-total').textContent = metrics.orders.toLocaleString();
    document.querySelector('#conversion-rate').textContent =
      `${(metrics.conversionRate * 100).toFixed(2)}%`;
    document.querySelector('#upload-id').textContent = `Import reference: ${upload.id}`;
    metricsPanel.hidden = false;
  }

  async function refreshUploads() {
    const { uploads } = await request('/api/uploads');
    uploadList.replaceChildren();
    for (const upload of uploads) {
      const item = document.createElement('li');
      item.textContent = `${new Date(upload.createdAt).toLocaleString()} — ${upload.metrics.rowCount} daily rows`;
      uploadList.append(item);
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
      loginPanel.hidden = true;
      analyticsPanel.hidden = false;
      await refreshUploads();
    } catch (error) {
      loginStatus.textContent = error.message;
    }
  });

  document.querySelector('#upload-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    uploadStatus.textContent = '';
    metricsPanel.hidden = true;
    const file = document.querySelector('#sales-file').files[0];
    if (!file) {
      uploadStatus.textContent = 'Choose a CSV file to import.';
      return;
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      uploadStatus.textContent = 'CSV exceeds the 1 MB upload limit.';
      return;
    }
    if (!file.name.toLowerCase().endsWith('.csv') || file.type !== 'text/csv') {
      uploadStatus.textContent = 'Choose a .csv file with the text/csv type.';
      return;
    }

    uploadStatus.textContent = 'Validating and importing…';
    try {
      const upload = await request('/api/uploads', {
        method: 'POST',
        headers: { 'content-type': 'text/csv' },
        body: file,
      });
      renderMetrics(upload);
      uploadStatus.textContent = 'Import complete. Sales metrics and conversion funnel refreshed.';
      await refreshUploads();
    } catch (error) {
      uploadStatus.textContent = error.message;
    }
  });
})();
