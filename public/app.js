(() => {
  const loginView = document.getElementById('loginView');
  const loginForm = document.getElementById('loginForm');
  const passcodeInput = document.getElementById('passcodeInput');
  const loginError = document.getElementById('loginError');
  const strips = document.getElementById('strips');
  const emptyState = document.getElementById('emptyState');
  const listView = document.getElementById('listView');
  const detailView = document.getElementById('detailView');
  const backBtn = document.getElementById('backBtn');
  const banner = document.getElementById('banner');
  const detailTitle = document.getElementById('detailTitle');
  const detailStatus = document.getElementById('detailStatus');
  const detailTabs = document.getElementById('detailTabs');
  const scrollback = document.getElementById('scrollback');
  const menuOptions = document.getElementById('menuOptions');
  const txForm = document.getElementById('txForm');
  const txInput = document.getElementById('txInput');
  const txBtn = document.getElementById('txBtn');
  const stopBtn = document.getElementById('stopBtn');

  const STATUS_LABEL = {
    'needs-input': 'NEEDS INPUT',
    running: 'RUNNING',
    idle: 'IDLE',
  };
  const STATUS_ORDER = { 'needs-input': 0, running: 1, idle: 2 };

  let listTimer = null;
  let detailTimer = null;
  let currentRef = null;
  let currentSurfaceId = null;
  let lastScrollbackLines = [];
  let lastKnownType = null;
  let sessionTitles = {};
  let sessionStatuses = {};

  const NO_GAP_TYPES = new Set(['blank', 'rule', 'prompt-empty']);

  function lineGapFlags(lines, priorType) {
    const flags = [];
    let prevType = priorType;
    for (const entry of lines) {
      if (NO_GAP_TYPES.has(entry.type)) {
        flags.push(false);
        continue;
      }
      flags.push(prevType !== null && entry.type !== prevType);
      prevType = entry.type;
    }
    return { flags, lastType: prevType };
  }

  async function fetchJSON(url, options) {
    const res = await fetch(url, options);
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      const err = new Error(body.error || `Request failed (${res.status})`);
      err.status = res.status;
      throw err;
    }
    return res.json();
  }

  function handleFetchError(err) {
    if (err.status === 401) {
      showLogin();
      return;
    }
    showBanner('Lost signal to cmux — retrying…');
  }

  function showBanner(message) {
    banner.textContent = message;
    banner.hidden = false;
  }

  function hideBanner() {
    banner.hidden = true;
  }

  function timeAgo(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
  }

  function renderList(sessions) {
    sessionTitles = {};
    sessionStatuses = {};
    sessions.forEach((s) => {
      sessionTitles[s.ref] = s.title;
      sessionStatuses[s.ref] = s.status;
    });

    const sorted = [...sessions].sort((a, b) => {
      const byStatus = STATUS_ORDER[a.status] - STATUS_ORDER[b.status];
      if (byStatus !== 0) return byStatus;
      return (b.updatedAt || '').localeCompare(a.updatedAt || '');
    });

    strips.innerHTML = '';
    emptyState.hidden = sorted.length > 0;

    for (const s of sorted) {
      const li = document.createElement('li');
      li.className = 'strip';
      li.dataset.status = s.status;
      li.tabIndex = 0;
      li.innerHTML = `
        <div class="strip-top">
          <span>${escapeHtml(s.title)}</span>
          <span class="strip-status"><span class="dot"></span>${STATUS_LABEL[s.status]}</span>
        </div>
        <div class="strip-preview">${escapeHtml(s.preview || '')}</div>
        <div class="strip-time">${timeAgo(s.updatedAt)}</div>
      `;
      li.addEventListener('click', () => openSession(s.ref));
      strips.appendChild(li);
    }
  }

  async function refreshList() {
    try {
      const sessions = await fetchJSON('/api/sessions');
      hideBanner();
      renderList(sessions);
    } catch (err) {
      handleFetchError(err);
    }
  }

  function linesEqual(a, b) {
    return a.type === b.type && a.text === b.text;
  }

  function createLineElement(entry, gap) {
    const div = document.createElement('div');
    div.className = `line line-${entry.type}` + (gap ? ' line-gap' : '');
    if (entry.text) div.textContent = entry.text;
    return div;
  }

  function appendYouBubble(text) {
    const nearBottom =
      scrollback.scrollHeight - scrollback.scrollTop - scrollback.clientHeight < 40;
    const div = document.createElement('div');
    div.className = 'line line-you fresh';
    div.textContent = text;
    scrollback.appendChild(div);
    if (nearBottom) scrollback.scrollTop = scrollback.scrollHeight;
    return div;
  }

  function renderScrollbackLines(lines) {
    const nearBottom =
      scrollback.scrollHeight - scrollback.scrollTop - scrollback.clientHeight < 40;

    const isExtension =
      lastScrollbackLines.length > 0 &&
      lines.length >= lastScrollbackLines.length &&
      lastScrollbackLines.every((entry, i) => linesEqual(entry, lines[i]));

    if (isExtension) {
      const newLines = lines.slice(lastScrollbackLines.length);
      const { flags, lastType } = lineGapFlags(newLines, lastKnownType);
      newLines.forEach((entry, i) => {
        const el = createLineElement(entry, flags[i]);
        el.classList.add('fresh');
        scrollback.appendChild(el);
      });
      lastKnownType = lastType;
    } else {
      scrollback.innerHTML = '';
      const { flags, lastType } = lineGapFlags(lines, null);
      lines.forEach((entry, i) => {
        scrollback.appendChild(createLineElement(entry, flags[i]));
      });
      lastKnownType = lastType;
    }
    lastScrollbackLines = lines;

    if (nearBottom) {
      scrollback.scrollTop = scrollback.scrollHeight;
    }
  }

  function renderMenuOptions(options) {
    menuOptions.innerHTML = '';
    if (!options || !options.length) {
      menuOptions.hidden = true;
      return;
    }
    for (const opt of options) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'menu-option-btn' + (opt.isDefault ? ' is-default' : '');
      btn.textContent = `${opt.number}. ${opt.label}`;
      btn.addEventListener('click', () => sendMessage(opt.number, `${opt.number}. ${opt.label}`));
      menuOptions.appendChild(btn);
    }
    menuOptions.hidden = false;
  }

  function renderTabs(tabs, activeSurfaceId) {
    detailTabs.innerHTML = '';
    for (const tab of tabs) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'tab-chip' + (tab.id === activeSurfaceId ? ' is-active' : '');
      btn.textContent = tab.title;
      btn.addEventListener('click', () => switchTab(tab.id));
      detailTabs.appendChild(btn);
    }
  }

  function switchTab(surfaceId) {
    if (surfaceId === currentSurfaceId) return;
    currentSurfaceId = surfaceId;
    lastScrollbackLines = [];
    lastKnownType = null;
    scrollback.innerHTML = '';
    refreshDetail();
  }

  async function refreshDetail() {
    try {
      const surfaceParam = currentSurfaceId ? `&surface=${encodeURIComponent(currentSurfaceId)}` : '';
      const data = await fetchJSON(
        `/api/sessions/${encodeURIComponent(currentRef)}/screen?lines=200${surfaceParam}`
      );
      hideBanner();
      currentSurfaceId = data.activeSurfaceId;
      renderScrollbackLines(data.lines);
      renderTabs(data.tabs, data.activeSurfaceId);
      renderMenuOptions(data.options);
    } catch (err) {
      handleFetchError(err);
    }
  }

  function stopTimers() {
    if (listTimer) clearInterval(listTimer);
    if (detailTimer) clearInterval(detailTimer);
    listTimer = null;
    detailTimer = null;
  }

  function showLogin() {
    stopTimers();
    hideBanner();
    listView.hidden = true;
    detailView.hidden = true;
    loginView.hidden = false;
    backBtn.hidden = true;
    passcodeInput.value = '';
    loginError.hidden = true;
    passcodeInput.focus();
  }

  function showList() {
    stopTimers();
    currentRef = null;
    loginView.hidden = true;
    detailView.hidden = true;
    listView.hidden = false;
    backBtn.hidden = true;
    refreshList();
    listTimer = setInterval(refreshList, 5000);
  }

  function openSession(ref) {
    stopTimers();
    currentRef = ref;
    currentSurfaceId = null;
    lastScrollbackLines = [];
    lastKnownType = null;
    scrollback.innerHTML = '';
    detailTitle.textContent = sessionTitles[ref] || ref;
    detailStatus.textContent = STATUS_LABEL[sessionStatuses[ref]] || '';
    detailTabs.innerHTML = '';
    menuOptions.hidden = true;
    menuOptions.innerHTML = '';
    listView.hidden = true;
    detailView.hidden = false;
    backBtn.hidden = false;
    refreshDetail();
    detailTimer = setInterval(refreshDetail, 3000);
  }

  backBtn.addEventListener('click', showList);

  loginForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const value = passcodeInput.value.trim();
    if (!value) return;
    try {
      await fetchJSON('/api/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ passcode: value }),
      });
      loginError.hidden = true;
      showList();
    } catch (err) {
      loginError.textContent = err.message;
      loginError.hidden = false;
      passcodeInput.value = '';
      passcodeInput.focus();
    }
  });

  async function sendMessage(text, displayText) {
    if (!text || !currentRef) return;
    txBtn.disabled = true;
    txBtn.classList.add('sent');
    txInput.value = '';
    const bubble = appendYouBubble(displayText !== undefined ? displayText : text);
    try {
      await fetchJSON(`/api/sessions/${encodeURIComponent(currentRef)}/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text, surfaceId: currentSurfaceId }),
      });
      await refreshDetail();
    } catch (err) {
      bubble.classList.add('failed');
      if (err.status === 401) {
        showLogin();
      } else {
        showBanner(err.message);
      }
    } finally {
      txBtn.disabled = false;
      setTimeout(() => txBtn.classList.remove('sent'), 300);
    }
  }

  txForm.addEventListener('submit', (event) => {
    event.preventDefault();
    sendMessage(txInput.value.trim());
  });

  stopBtn.addEventListener('click', async () => {
    if (!currentRef) return;
    stopBtn.disabled = true;
    stopBtn.classList.add('sent');
    try {
      await fetchJSON(`/api/sessions/${encodeURIComponent(currentRef)}/stop`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ surfaceId: currentSurfaceId }),
      });
      await refreshDetail();
    } catch (err) {
      if (err.status === 401) {
        showLogin();
      } else {
        showBanner(err.message);
      }
    } finally {
      stopBtn.disabled = false;
      setTimeout(() => stopBtn.classList.remove('sent'), 300);
    }
  });

  txInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      sendMessage(txInput.value.trim());
    }
  });

  showList();
})();
