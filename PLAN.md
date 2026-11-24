# Squawk (cmux remote) Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans to work through this
> plan. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **No git steps in this plan.** `cmux-remote/` sits inside the `plato`
> working copy but the whole `plato` directory is already excluded by the
> parent repo's `.gitignore` (confirmed via `git check-ignore -v`), so nothing
> here gets committed. Do not run `git add`/`git commit` for these files.
>
> **No worktree.** brainstorming normally sets one up, but this is a brand
> new, already-ignored directory with zero interaction with tracked code —
> a worktree buys no safety here, so this plan skips it.

**Goal:** A Node/Express server that wraps the `cmux` CLI and serves a mobile
web UI ("Squawk") so cmux sessions can be viewed and replied to from a phone
over the same wifi/hotspot as the laptop.

**Architecture:** `cmuxClient.js` shells out to the `cmux` CLI and exposes
pure, unit-testable parsing/selection logic plus three async operations
(list sessions, read one session's terminal + sibling tab names, send text).
`server.js` is a thin Express layer exposing that as three JSON routes and
serving the static frontend. `public/` is a no-build vanilla HTML/CSS/JS
mobile UI themed as a flight-strip board ("Squawk" — see `DESIGN.md`).

**Tech Stack:** Node.js (v23 installed), Express (only prod dependency),
Node's built-in `node:test` runner (no extra test dependency needed).

Full rationale and UI direction: see `DESIGN.md` in this same folder.

---

## Task 1: Project scaffold

**Files:**
- Create: `cmux-remote/package.json`

- [ ] **Step 1: Write package.json**

```json
{
  "name": "squawk",
  "version": "1.0.0",
  "private": true,
  "description": "Mobile remote control for cmux sessions",
  "main": "server.js",
  "scripts": {
    "start": "node server.js",
    "test": "node --test"
  },
  "dependencies": {
    "express": "^4.21.0"
  }
}
```

- [ ] **Step 2: Install dependencies**

Run: `cd /Users/utkarshsi/Documents/PLATO/bootstrap/plato/cmux-remote && npm install`
Expected: creates `node_modules/` and `package-lock.json`, no errors.

- [ ] **Step 3: Verify Express resolves**

Run: `node -e "require('express'); console.log('ok')"`
Expected output: `ok`

---

## Task 2: Pure logic in cmuxClient.js — status parsing and surface selection

This is the only logic worth unit testing here: everything else is a thin
`execFile` wrapper around a real external program. These two functions are
pure (no I/O) and easy to get subtly wrong, so they get TDD treatment with
fixtures shaped exactly like real `cmux` output (captured earlier from a
live machine).

**Files:**
- Create: `cmux-remote/cmuxClient.js`
- Create: `cmux-remote/cmuxClient.test.js`

- [ ] **Step 1: Write the failing tests**

```js
// cmux-remote/cmuxClient.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseStatus,
  pickFocusedTerminalSurface,
  WorkspaceNotFoundError,
  NoTerminalSurfaceError,
} = require('./cmuxClient');

test('parseStatus: no entries means idle', () => {
  assert.equal(parseStatus('No status entries'), 'idle');
});

test('parseStatus: running', () => {
  assert.equal(
    parseStatus('claude_code=Running icon=bolt.fill color=#4C8DFF'),
    'running'
  );
});

test('parseStatus: needs input', () => {
  assert.equal(
    parseStatus('claude_code=Needs input icon=bell.fill color=#4C8DFF'),
    'needs-input'
  );
});

function fixtureTree(paneOverrides) {
  return {
    windows: [
      {
        ref: 'window:1',
        workspaces: [
          {
            ref: 'workspace:1',
            panes: [
              {
                ref: 'pane:1',
                active: true,
                selected_surface_ref: 'surface:32',
                surfaces: [
                  { ref: 'surface:25', type: 'terminal', title: 'React Spike' },
                  { ref: 'surface:3', type: 'terminal', title: 'Reskin Parent' },
                  { ref: 'surface:32', type: 'terminal', title: 'Reskin CAD' },
                  { ref: 'surface:17', type: 'terminal', title: 'shell' },
                ],
                ...paneOverrides,
              },
            ],
          },
        ],
      },
    ],
  };
}

test('pickFocusedTerminalSurface: uses the selected terminal surface and lists sibling tabs', () => {
  const result = pickFocusedTerminalSurface(fixtureTree(), 'workspace:1');
  assert.equal(result.surfaceRef, 'surface:32');
  assert.deepEqual(result.tabs, ['React Spike', 'Reskin Parent', 'shell']);
});

test('pickFocusedTerminalSurface: falls back to first terminal when the selected tab is not a terminal', () => {
  const tree = fixtureTree({
    selected_surface_ref: 'surface:99',
    surfaces: [
      { ref: 'surface:99', type: 'markdown', title: 'README preview' },
      { ref: 'surface:25', type: 'terminal', title: 'React Spike' },
      { ref: 'surface:3', type: 'terminal', title: 'Reskin Parent' },
    ],
  });
  const result = pickFocusedTerminalSurface(tree, 'workspace:1');
  assert.equal(result.surfaceRef, 'surface:25');
  assert.deepEqual(result.tabs, ['README preview', 'Reskin Parent']);
});

test('pickFocusedTerminalSurface: throws when the workspace does not exist', () => {
  assert.throws(
    () => pickFocusedTerminalSurface(fixtureTree(), 'workspace:999'),
    WorkspaceNotFoundError
  );
});

test('pickFocusedTerminalSurface: throws when no surface in the pane is a terminal', () => {
  const tree = fixtureTree({
    selected_surface_ref: 'surface:99',
    surfaces: [{ ref: 'surface:99', type: 'markdown', title: 'README preview' }],
  });
  assert.throws(
    () => pickFocusedTerminalSurface(tree, 'workspace:1'),
    NoTerminalSurfaceError
  );
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd /Users/utkarshsi/Documents/PLATO/bootstrap/plato/cmux-remote && node --test`
Expected: fails with `Cannot find module './cmuxClient'` (file doesn't exist yet).

- [ ] **Step 3: Write cmuxClient.js — pure logic plus exec-backed operations**

```js
// cmux-remote/cmuxClient.js
const { execFile } = require('node:child_process');

class CmuxUnavailableError extends Error {}
class WorkspaceNotFoundError extends Error {}
class NoTerminalSurfaceError extends Error {}

function parseStatus(raw) {
  const trimmed = (raw || '').trim();
  if (trimmed === '' || trimmed === 'No status entries') return 'idle';
  const match = trimmed.match(/claude_code=(.*?)\s+icon=/);
  const value = (match ? match[1] : trimmed).toLowerCase();
  if (value.includes('needs input')) return 'needs-input';
  if (value.includes('running')) return 'running';
  return 'idle';
}

function findWorkspace(tree, workspaceRef) {
  for (const win of tree.windows || []) {
    for (const ws of win.workspaces || []) {
      if (ws.ref === workspaceRef) return ws;
    }
  }
  return null;
}

function pickFocusedTerminalSurface(tree, workspaceRef) {
  const workspace = findWorkspace(tree, workspaceRef);
  if (!workspace) {
    throw new WorkspaceNotFoundError(`No workspace found for ref ${workspaceRef}`);
  }
  const panes = workspace.panes || [];
  const pane = panes.find((p) => p.active) || panes[0];
  const surfaces = (pane && pane.surfaces) || [];
  const selected = surfaces.find((s) => s.ref === pane?.selected_surface_ref);
  const terminal =
    selected && selected.type === 'terminal'
      ? selected
      : surfaces.find((s) => s.type === 'terminal');
  if (!terminal) {
    throw new NoTerminalSurfaceError(`Workspace ${workspaceRef} has no terminal surface`);
  }
  const tabs = surfaces
    .filter((s) => s.ref !== terminal.ref)
    .map((s) => s.title)
    .filter(Boolean);
  return { surfaceRef: terminal.ref, tabs };
}

function createCmuxClient({ bin = 'cmux' } = {}) {
  function run(args) {
    return new Promise((resolve, reject) => {
      execFile(bin, args, { maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) {
          reject(new CmuxUnavailableError((stderr || err.message || '').trim()));
          return;
        }
        resolve(stdout);
      });
    });
  }

  async function listSessions() {
    const listOut = await run(['workspace', 'list', '--json']);
    const { workspaces = [] } = JSON.parse(listOut);
    const sessions = [];
    for (const ws of workspaces) {
      const statusOut = await run(['list-status', '--workspace', ws.ref]);
      sessions.push({
        ref: ws.ref,
        title: ws.custom_title || ws.title || ws.ref,
        preview: ws.latest_conversation_message || '',
        updatedAt: ws.latest_submitted_at || null,
        status: parseStatus(statusOut),
      });
    }
    return sessions;
  }

  async function getSessionDetail(ref, lines = 200) {
    const treeOut = await run(['tree', '--all', '--json']);
    const tree = JSON.parse(treeOut);
    const { surfaceRef, tabs } = pickFocusedTerminalSurface(tree, ref);
    const text = await run([
      'read-screen',
      '--workspace', ref,
      '--surface', surfaceRef,
      '--scrollback',
      '--lines', String(lines),
    ]);
    return { text, tabs };
  }

  async function sendText(ref, text) {
    const treeOut = await run(['tree', '--all', '--json']);
    const tree = JSON.parse(treeOut);
    const { surfaceRef } = pickFocusedTerminalSurface(tree, ref);
    await run(['send', '--workspace', ref, '--surface', surfaceRef, '--', `${text}\n`]);
    return { ok: true };
  }

  return { listSessions, getSessionDetail, sendText };
}

module.exports = {
  parseStatus,
  pickFocusedTerminalSurface,
  createCmuxClient,
  CmuxUnavailableError,
  WorkspaceNotFoundError,
  NoTerminalSurfaceError,
};
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd /Users/utkarshsi/Documents/PLATO/bootstrap/plato/cmux-remote && node --test`
Expected: all 7 tests pass (`# pass 7`, `# fail 0`).

---

## Task 3: Wire up the real cmux CLI (manual verification, not unit tests)

`listSessions`/`getSessionDetail`/`sendText` are thin `execFile` wrappers
around the real desktop app that's already running on this machine — that
*is* the target environment, so verification here means calling them against
the live `cmux` process and eyeballing the result, not building a mock. No
new files; this just confirms Task 2's implementation against reality before
building the server on top of it.

- [ ] **Step 1: Smoke-test listSessions against the real cmux**

Run:
```bash
cd /Users/utkarshsi/Documents/PLATO/bootstrap/plato/cmux-remote
node -e "
const { createCmuxClient } = require('./cmuxClient');
createCmuxClient().listSessions().then(s => console.log(JSON.stringify(s, null, 2)));
"
```
Expected: a JSON array, one entry per cmux sidebar item, each with `ref`,
`title` matching the sidebar (e.g. `Support`, `Boris`, `Tech Debt workflow`),
`status` one of `idle`/`running`/`needs-input`, and a non-empty `preview`.

- [ ] **Step 2: Smoke-test getSessionDetail for one real session**

Run (swap `workspace:1` for a `ref` from Step 1's output):
```bash
node -e "
const { createCmuxClient } = require('./cmuxClient');
createCmuxClient().getSessionDetail('workspace:1', 40).then(d => {
  console.log('tabs:', d.tabs);
  console.log('--- tail ---');
  console.log(d.text.split('\n').slice(-10).join('\n'));
});
"
```
Expected: `tabs` lists the other open tab titles for that workspace; the
tail of `text` matches what's visible in that session's terminal in cmux.

- [ ] **Step 3: Smoke-test sendText for one real session**

Pick a session that is currently idle (safe to poke). Run:
```bash
node -e "
const { createCmuxClient } = require('./cmuxClient');
createCmuxClient().sendText('workspace:1', 'echo squawk-smoke-test').then(console.log);
"
```
Expected: prints `{ ok: true }`, and switching to that session in cmux shows
`echo squawk-smoke-test` typed and submitted in its terminal.

---

## Task 4: Express server

**Files:**
- Create: `cmux-remote/server.js`

- [ ] **Step 1: Write server.js**

```js
// cmux-remote/server.js
const express = require('express');
const path = require('node:path');
const {
  createCmuxClient,
  CmuxUnavailableError,
  WorkspaceNotFoundError,
  NoTerminalSurfaceError,
} = require('./cmuxClient');

const PORT = process.env.PORT || 4287;
const cmux = createCmuxClient();
const app = express();

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/sessions', async (req, res, next) => {
  try {
    res.json(await cmux.listSessions());
  } catch (err) {
    next(err);
  }
});

app.get('/api/sessions/:ref/screen', async (req, res, next) => {
  try {
    const lines = Number(req.query.lines) || 200;
    res.json(await cmux.getSessionDetail(req.params.ref, lines));
  } catch (err) {
    next(err);
  }
});

app.post('/api/sessions/:ref/send', async (req, res, next) => {
  try {
    const text = String((req.body && req.body.text) || '');
    if (!text.trim()) {
      res.status(400).json({ error: 'text is required' });
      return;
    }
    res.json(await cmux.sendText(req.params.ref, text));
  } catch (err) {
    next(err);
  }
});

app.use((err, req, res, next) => {
  if (err instanceof CmuxUnavailableError) {
    res.status(503).json({ error: 'Lost signal to cmux — is the app running?' });
    return;
  }
  if (err instanceof WorkspaceNotFoundError || err instanceof NoTerminalSurfaceError) {
    res.status(404).json({ error: err.message });
    return;
  }
  console.error(err);
  res.status(500).json({ error: 'Unexpected error' });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Squawk listening on http://0.0.0.0:${PORT}`);
});
```

- [ ] **Step 2: Start the server**

Run: `cd /Users/utkarshsi/Documents/PLATO/bootstrap/plato/cmux-remote && node server.js`
Expected: prints `Squawk listening on http://0.0.0.0:4287` and keeps running.

- [ ] **Step 3: Verify the API with curl (in a second terminal)**

```bash
curl -s http://localhost:4287/api/sessions | head -c 500
```
Expected: JSON array, same shape as Task 3 Step 1.

```bash
curl -s "http://localhost:4287/api/sessions/workspace:1/screen?lines=20"
```
Expected: `{"text": "...", "tabs": [...]}`.

```bash
curl -s -X POST http://localhost:4287/api/sessions/workspace:1/send \
  -H 'content-type: application/json' \
  -d '{"text":"echo squawk-curl-test"}'
```
Expected: `{"ok":true}`, and the command shows up in that session's terminal.

- [ ] **Step 4: Verify the error path**

Run: `curl -s -o /dev/null -w '%{http_code}\n' http://localhost:4287/api/sessions/workspace:9999/screen`
Expected: `404` (workspace not found).

Stop the server (Ctrl-C) before moving on.

---

## Task 5: Squawk frontend

No build step, no external font/CDN dependency — this may run on a phone
tethered to the laptop's hotspot with no general internet access, so fonts
fall back to solid system stacks rather than fetching from Google Fonts.

**Files:**
- Create: `cmux-remote/public/index.html`
- Create: `cmux-remote/public/style.css`
- Create: `cmux-remote/public/app.js`

- [ ] **Step 1: Write index.html**

```html
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Squawk</title>
<link rel="stylesheet" href="style.css">
</head>
<body>
  <header class="topbar">
    <button id="backBtn" class="back-btn" hidden aria-label="Back">&larr;</button>
    <h1 class="brand">SQUAWK</h1>
  </header>

  <div id="banner" class="banner" role="status" hidden></div>

  <main id="listView" class="view">
    <ul id="strips" class="strips"></ul>
    <p id="emptyState" class="empty" hidden>No traffic. All agents idle.</p>
  </main>

  <main id="detailView" class="view" hidden>
    <div class="detail-header">
      <div id="detailTitle" class="callsign"></div>
      <div id="detailStatus" class="status-pill"></div>
    </div>
    <div id="detailTabs" class="tabs"></div>
    <pre id="scrollback" class="scrollback"></pre>
    <form id="txForm" class="tx-bar">
      <textarea id="txInput" rows="1" enterkeyhint="send"
        placeholder="Type a message&hellip;" autocomplete="off"></textarea>
      <button type="submit" id="txBtn" class="tx-btn" aria-label="Send">TX</button>
    </form>
  </main>

  <script src="app.js"></script>
</body>
</html>
```

- [ ] **Step 2: Write style.css**

```css
:root {
  --bg: #0B1220;
  --panel: #121B2E;
  --text: #E8EEF5;
  --text-dim: #7C8AA3;
  --normal: #33D17A;
  --attention: #FF9F1C;
  --alert: #FF4757;
  --accent: #A78BFA;
  --mono: ui-monospace, "SF Mono", "Menlo", monospace;
  --sans: -apple-system, "Helvetica Neue", Arial, sans-serif;
}

* { box-sizing: border-box; }

html, body {
  margin: 0;
  background: var(--bg);
  color: var(--text);
  font-family: var(--sans);
  height: 100%;
}

body {
  display: flex;
  flex-direction: column;
  padding-top: env(safe-area-inset-top);
  padding-bottom: env(safe-area-inset-bottom);
}

.topbar {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 14px 16px;
  border-bottom: 1px solid #1D2A44;
}

.brand {
  font-family: var(--mono);
  font-size: 15px;
  letter-spacing: 0.12em;
  margin: 0;
  color: var(--text-dim);
}

.back-btn {
  background: none;
  border: none;
  color: var(--text);
  font-size: 20px;
  line-height: 1;
  padding: 4px 8px;
  cursor: pointer;
}

.banner {
  background: var(--alert);
  color: #1a0000;
  font-family: var(--mono);
  font-size: 13px;
  padding: 8px 16px;
  text-align: center;
}

.view {
  flex: 1;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.strips {
  list-style: none;
  margin: 0;
  padding: 12px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.strip {
  background: var(--panel);
  border-left: 4px solid var(--text-dim);
  border-radius: 6px;
  padding: 10px 12px;
  cursor: pointer;
  animation: strip-in 220ms ease-out both;
}

.strip[data-status="needs-input"] { border-left-color: var(--attention); }
.strip[data-status="running"] { border-left-color: var(--normal); }
.strip[data-status="idle"] { border-left-color: var(--text-dim); }

.strip-top {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  font-family: var(--mono);
  font-size: 13px;
}

.strip-status {
  color: var(--text-dim);
  display: flex;
  align-items: center;
  gap: 6px;
}

.dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: currentColor;
  display: inline-block;
}

.strip[data-status="needs-input"] .dot {
  color: var(--attention);
  animation: pulse 1.6s ease-in-out infinite;
}
.strip[data-status="running"] .dot { color: var(--normal); }
.strip[data-status="idle"] .dot { color: var(--text-dim); }

.strip-preview {
  margin-top: 6px;
  font-size: 14px;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.strip-time {
  margin-top: 4px;
  font-family: var(--mono);
  font-size: 11px;
  color: var(--text-dim);
}

.empty {
  text-align: center;
  color: var(--text-dim);
  font-family: var(--mono);
  margin-top: 40px;
}

.detail-header {
  padding: 12px 16px 4px;
}

.callsign {
  font-family: var(--mono);
  font-size: 16px;
  letter-spacing: 0.04em;
}

.status-pill {
  font-family: var(--mono);
  font-size: 12px;
  color: var(--text-dim);
  margin-top: 2px;
}

.tabs {
  padding: 0 16px 8px;
  font-family: var(--mono);
  font-size: 11px;
  color: var(--text-dim);
  overflow-x: auto;
  white-space: nowrap;
}

.scrollback {
  flex: 1;
  margin: 0;
  padding: 12px 16px;
  overflow-y: auto;
  font-family: var(--mono);
  font-size: 13px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
  background: var(--panel);
}

.fresh { animation: fade-in 250ms ease-out both; }

.tx-bar {
  display: flex;
  gap: 10px;
  padding: 10px 12px;
  border-top: 1px solid #1D2A44;
  align-items: flex-end;
}

.tx-bar textarea {
  flex: 1;
  resize: none;
  background: var(--panel);
  border: 1px solid #1D2A44;
  border-radius: 10px;
  color: var(--text);
  font-family: var(--sans);
  font-size: 15px;
  padding: 10px 12px;
  max-height: 120px;
}

.tx-btn {
  width: 52px;
  height: 44px;
  border-radius: 22px;
  border: none;
  background: var(--accent);
  color: #17102b;
  font-family: var(--mono);
  font-weight: 700;
  font-size: 13px;
  cursor: pointer;
  transition: transform 80ms ease-out;
}

.tx-btn:active { transform: scale(0.92); }

.tx-btn.sent {
  box-shadow: 0 0 0 4px rgba(167, 139, 250, 0.45);
}

@keyframes strip-in {
  from { opacity: 0; transform: translateY(6px); }
  to { opacity: 1; transform: translateY(0); }
}

@keyframes fade-in {
  from { opacity: 0; }
  to { opacity: 1; }
}

@keyframes pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.35; }
}

@media (prefers-reduced-motion: reduce) {
  .strip, .fresh { animation: none; }
  .strip[data-status="needs-input"] .dot { animation: none; }
}
```

- [ ] **Step 3: Write app.js**

```js
// cmux-remote/public/app.js
(() => {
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
  const txForm = document.getElementById('txForm');
  const txInput = document.getElementById('txInput');
  const txBtn = document.getElementById('txBtn');

  const STATUS_LABEL = {
    'needs-input': 'NEEDS INPUT',
    running: 'RUNNING',
    idle: 'IDLE',
  };
  const STATUS_ORDER = { 'needs-input': 0, running: 1, idle: 2 };

  let listTimer = null;
  let detailTimer = null;
  let currentRef = null;
  let lastScrollbackText = '';
  let sessionTitles = {};

  async function fetchJSON(url, options) {
    const res = await fetch(url, options);
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error || `Request failed (${res.status})`);
    }
    return res.json();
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

  function renderList(sessions) {
    sessionTitles = {};
    sessions.forEach((s) => { sessionTitles[s.ref] = s.title; });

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

  function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
  }

  async function refreshList() {
    try {
      const sessions = await fetchJSON('/api/sessions');
      hideBanner();
      renderList(sessions);
    } catch (err) {
      showBanner('Lost signal to cmux — retrying…');
    }
  }

  function appendScrollback(text) {
    const nearBottom =
      scrollback.scrollHeight - scrollback.scrollTop - scrollback.clientHeight < 40;

    if (lastScrollbackText && text.startsWith(lastScrollbackText)) {
      const delta = text.slice(lastScrollbackText.length);
      if (delta) {
        const span = document.createElement('span');
        span.className = 'fresh';
        span.textContent = delta;
        scrollback.appendChild(span);
      }
    } else {
      scrollback.textContent = text;
    }
    lastScrollbackText = text;

    if (nearBottom) {
      scrollback.scrollTop = scrollback.scrollHeight;
    }
  }

  async function refreshDetail() {
    try {
      const data = await fetchJSON(`/api/sessions/${encodeURIComponent(currentRef)}/screen?lines=200`);
      hideBanner();
      appendScrollback(data.text);
      detailTabs.textContent = data.tabs.length ? `+ ${data.tabs.join(' · ')}` : '';
    } catch (err) {
      showBanner('Lost signal to cmux — retrying…');
    }
  }

  function stopTimers() {
    if (listTimer) clearInterval(listTimer);
    if (detailTimer) clearInterval(detailTimer);
    listTimer = null;
    detailTimer = null;
  }

  function showList() {
    stopTimers();
    currentRef = null;
    detailView.hidden = true;
    listView.hidden = false;
    backBtn.hidden = true;
    refreshList();
    listTimer = setInterval(refreshList, 5000);
  }

  function openSession(ref) {
    stopTimers();
    currentRef = ref;
    lastScrollbackText = '';
    scrollback.textContent = '';
    detailTitle.textContent = sessionTitles[ref] || ref;
    detailStatus.textContent = '';
    detailTabs.textContent = '';
    listView.hidden = true;
    detailView.hidden = false;
    backBtn.hidden = false;
    refreshDetail();
    detailTimer = setInterval(refreshDetail, 3000);
  }

  backBtn.addEventListener('click', showList);

  txForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const text = txInput.value.trim();
    if (!text || !currentRef) return;
    txBtn.disabled = true;
    txBtn.classList.add('sent');
    try {
      await fetchJSON(`/api/sessions/${encodeURIComponent(currentRef)}/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text }),
      });
      txInput.value = '';
      await refreshDetail();
    } catch (err) {
      showBanner(err.message);
    } finally {
      txBtn.disabled = false;
      setTimeout(() => txBtn.classList.remove('sent'), 300);
    }
  });

  showList();
})();
```

- [ ] **Step 4: Manual verification in a desktop browser**

Run: `cd /Users/utkarshsi/Documents/PLATO/bootstrap/plato/cmux-remote && node server.js`
Open: `http://localhost:4287/` in a browser.
Expected: a dark list of flight strips matching the cmux sidebar, needs-input
sessions on top with a pulsing amber dot. Click one; expect the detail view
with recent terminal output and sibling tab names. Type a short message and
tap TX; expect it to appear in the real cmux terminal within ~3s (next poll).

Stop the server (Ctrl-C) before moving on.

---

## Task 6: Auto-start via launchd

**Files:**
- Create: `cmux-remote/launchd/com.utkarshsi.cmux-remote.plist`
- Create: `cmux-remote/logs/` (directory for stdout/stderr logs)

- [ ] **Step 1: Confirm the node binary path**

Run: `which node`
Expected: `/opt/homebrew/bin/node` (used below — if different, substitute it
in Step 2).

- [ ] **Step 2: Write the launchd plist**

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
  "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.utkarshsi.cmux-remote</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/bin/node</string>
    <string>/Users/utkarshsi/Documents/PLATO/bootstrap/plato/cmux-remote/server.js</string>
  </array>
  <key>WorkingDirectory</key>
  <string>/Users/utkarshsi/Documents/PLATO/bootstrap/plato/cmux-remote</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>/Users/utkarshsi/Documents/PLATO/bootstrap/plato/cmux-remote/logs/out.log</string>
  <key>StandardErrorPath</key>
  <string>/Users/utkarshsi/Documents/PLATO/bootstrap/plato/cmux-remote/logs/err.log</string>
</dict>
</plist>
```

- [ ] **Step 3: Create the logs directory**

Run: `mkdir -p /Users/utkarshsi/Documents/PLATO/bootstrap/plato/cmux-remote/logs`

- [ ] **Step 4: Install and load the agent**

```bash
cp /Users/utkarshsi/Documents/PLATO/bootstrap/plato/cmux-remote/launchd/com.utkarshsi.cmux-remote.plist \
   ~/Library/LaunchAgents/com.utkarshsi.cmux-remote.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.utkarshsi.cmux-remote.plist
```
Expected: no output (success). If it says the service is already loaded,
first run `launchctl bootout gui/$(id -u)/com.utkarshsi.cmux-remote`, then
retry the `bootstrap` command.

- [ ] **Step 5: Verify it's running**

Run: `launchctl list | grep cmux-remote`
Expected: a line showing PID and `0` exit status (or blank PID column if
just started; re-check with `curl` regardless).

Run: `curl -s http://localhost:4287/api/sessions | head -c 200`
Expected: JSON session list, same as Task 4's curl check — confirms the
launchd-managed process is the one serving requests.

---

## Task 7: README and phone verification

**Files:**
- Create: `cmux-remote/README.md`

- [ ] **Step 1: Write README.md**

```markdown
# Squawk

Mobile remote control for cmux sessions. See `DESIGN.md` for the full design
rationale and `PLAN.md` for how it was built.

## Running

Auto-starts at login via launchd (`~/Library/LaunchAgents/com.utkarshsi.cmux-remote.plist`).

- Check it's running: `launchctl list | grep cmux-remote`
- Restart it: `launchctl kickstart -k gui/$(id -u)/com.utkarshsi.cmux-remote`
- Stop it permanently: `launchctl bootout gui/$(id -u)/com.utkarshsi.cmux-remote`
- Logs: `cmux-remote/logs/out.log` and `cmux-remote/logs/err.log`
- Manual run (e.g. while iterating): `node server.js` from this folder.

## Using it from your phone

1. Connect your phone to the same wifi/hotspot as this laptop.
2. Find the laptop's LAN IP: `ipconfig getifaddr en0` (use `en1` if that's
   empty — check `ifconfig` if unsure which interface is active).
3. On the phone, open `http://<that-ip>:4287/`.

No login — anyone on the same network can view and send to your sessions.
Only use this on a personal hotspot you trust, not shared/public wifi.

## Keeping it working while traveling

macOS sleeps on lid-close unless in clamshell mode with an external display
connected. Keep the lid cracked open (or on a stand) instead of fully closing
it, or the server (and cmux itself) will go to sleep with it.

## Troubleshooting

"Lost signal to cmux — retrying…" banner means the server can't reach the
`cmux` CLI — either cmux quit, or the Mac went to sleep. Fix on the laptop
side; the phone page will recover on its own once it can.
```

- [ ] **Step 2: Final end-to-end check from the phone**

With the launchd-managed server running (Task 6), connect your phone to the
same wifi/hotspot as the laptop and open `http://<laptop-lan-ip>:4287/`.
Expected: the flight-strip list loads, matches what cmux's sidebar shows,
and sending a short message to an idle session lands in that session's
terminal in cmux within a few seconds.
