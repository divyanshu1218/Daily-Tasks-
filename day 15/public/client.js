(() => {
  const loginPanel = document.querySelector('#login-panel');
  const assistantPanel = document.querySelector('#assistant-panel');
  const loginStatus = document.querySelector('#login-status');
  const screeningStatus = document.querySelector('#screening-status');
  const screeningList = document.querySelector('#screening-list');
  const detailPanel = document.querySelector('#screening-detail');
  const reviewForm = document.querySelector('#review-form');
  const reviewStatus = document.querySelector('#review-status');
  let selectedScreeningId = null;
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

  function showAssistant() {
    loginPanel.hidden = true;
    assistantPanel.hidden = false;
  }

  async function loadCriteria() {
    const { version, criteria } = await request('/api/criteria');
    document.querySelector('#criteria-version').textContent = `Rubric version: ${version}`;
    const list = document.querySelector('#criteria-list');
    list.replaceChildren();
    for (const criterion of criteria) {
      const item = document.createElement('li');
      item.textContent = criterion.type === 'experience'
        ? `${criterion.label} — review dates and relevance`
        : `${criterion.label} — evidence terms: ${criterion.terms.join(', ')}`;
      list.append(item);
    }
  }

  function renderScreeningList(screenings) {
    screeningList.replaceChildren();
    for (const screening of screenings) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'screening-item';
      button.textContent = `${screening.candidateRef} — ${screening.status}`;
      button.addEventListener('click', () => {
        selectedScreeningId = screening.id;
        void loadDetail(screening.id).catch((error) => {
          screeningStatus.textContent = error.message;
        });
      });
      screeningList.append(button);
    }
  }

  async function refreshScreenings() {
    const { screenings } = await request('/api/screenings');
    renderScreeningList(screenings);
    if (selectedScreeningId) await loadDetail(selectedScreeningId);
    if (screenings.some((item) => item.status === 'queued' || item.status === 'processing')) {
      if (!refreshTimer) refreshTimer = setTimeout(() => {
        refreshTimer = null;
        void refreshScreenings().catch((error) => {
          screeningStatus.textContent = error.message;
        });
      }, 800);
    } else if (refreshTimer) {
      clearTimeout(refreshTimer);
      refreshTimer = null;
    }
  }

  function renderResult(result) {
    const article = document.createElement('article');
    article.className = 'result';
    const heading = document.createElement('h3');
    heading.textContent = result.label;
    const summary = document.createElement('strong');
    summary.textContent = result.result.replaceAll('_', ' ');
    const note = document.createElement('p');
    note.textContent = result.note;
    article.append(heading, summary, note);
    if (result.claimedYears !== undefined) {
      const years = document.createElement('p');
      years.textContent = `Self-reported: ${result.claimedYears ?? 'not found'} years; dated role evidence: ${result.datedYears ?? 'not found'} years.`;
      article.append(years);
    }
    for (const evidence of result.evidence) {
      const block = document.createElement('blockquote');
      block.textContent = `${evidence.source}: “${evidence.text}”`;
      article.append(block);
    }
    return article;
  }

  async function loadDetail(id) {
    const { screening, resumeText } = await request(`/api/screenings/${id}`);
    document.querySelector('#empty-detail').hidden = true;
    detailPanel.hidden = false;
    detailPanel.replaceChildren();
    const summary = document.createElement('p');
    summary.textContent = `${screening.candidateRef} — ${screening.status} — rubric ${screening.criteriaVersion}`;
    detailPanel.append(summary);
    const resumeHeading = document.createElement('h3');
    resumeHeading.textContent = 'Source resume';
    const resumeSource = document.createElement('pre');
    resumeSource.textContent = resumeText;
    detailPanel.append(resumeHeading, resumeSource);
    if (screening.failure) {
      const failure = document.createElement('p');
      failure.textContent = screening.failure;
      detailPanel.append(failure);
    }
    for (const result of screening.results || []) detailPanel.append(renderResult(result));
    if (screening.review) {
      const review = document.createElement('p');
      review.textContent = `Human decision: ${screening.review.outcome.replaceAll('_', ' ')} — ${screening.review.note}`;
      detailPanel.append(review);
    }
    reviewForm.hidden = screening.status !== 'needs_review';
    reviewStatus.textContent = '';

    const { events } = await request(`/api/audit?screeningId=${encodeURIComponent(id)}`);
    const auditList = document.querySelector('#audit-list');
    auditList.replaceChildren();
    document.querySelector('#audit-heading').hidden = events.length === 0;
    for (const event of events) {
      const item = document.createElement('li');
      item.textContent = `${event.createdAt} — ${event.actor}: ${event.action}`;
      auditList.append(item);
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
      showAssistant();
      try {
        await loadCriteria();
        await refreshScreenings();
      } catch (error) {
        screeningStatus.textContent = error.message;
      }
    } catch (error) {
      loginStatus.textContent = error.message;
    }
  });

  document.querySelector('#screening-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    screeningStatus.textContent = '';
    const resumeText = document.querySelector('#resume-text').value;
    if (!resumeText.trim()) {
      screeningStatus.textContent = 'Enter resume text before queuing a screening.';
      return;
    }
    screeningStatus.textContent = 'Queueing screening…';
    try {
      const screening = await request('/api/screenings', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          candidateRef: document.querySelector('#candidate-ref').value,
          resumeText,
        }),
      });
      selectedScreeningId = screening.id;
      screeningStatus.textContent = 'Accepted for evidence extraction; human review is required.';
      await refreshScreenings();
    } catch (error) {
      screeningStatus.textContent = error.message;
    }
  });

  document.querySelector('#edge-case').addEventListener('click', () => {
    document.querySelector('#candidate-ref').value = 'demo-conflicting-dates';
    document.querySelector('#resume-text').value = [
      'Summary: 8+ years of frontend experience.',
      'Frontend Engineer, Example Co, 2021–2024',
      'Contract UX Engineer, Side project, 2022–2024',
      'Built an accessible React interface with ARIA labels.',
    ].join('\n');
  });

  reviewForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    reviewStatus.textContent = '';
    try {
      await request(`/api/screenings/${selectedScreeningId}/review`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          outcome: document.querySelector('#review-outcome').value,
          note: document.querySelector('#review-note').value,
        }),
      });
      document.querySelector('#review-note').value = '';
      reviewStatus.textContent = 'Human disposition saved to the audit history.';
      await refreshScreenings();
    } catch (error) {
      reviewStatus.textContent = error.message;
    }
  });

  request('/api/screenings').then(async () => {
    showAssistant();
    await loadCriteria();
    await refreshScreenings();
  }).catch((error) => {
    if (error.status !== 401) loginStatus.textContent = error.message;
  });
})();
