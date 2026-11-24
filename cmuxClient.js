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

function parseMenuOptions(text) {
  const lines = (text || '').split('\n').slice(-12);
  const optionLine = /^\s*(❯|>)?\s*(\d+)\.\s+(.+?)\s*$/;
  const options = [];
  for (const line of lines) {
    const match = line.match(optionLine);
    if (match) {
      options.push({ number: match[2], label: match[3].trim(), isDefault: Boolean(match[1]) });
    }
  }
  return options.length >= 2 ? options : [];
}

function classifyLine(line) {
  const trimmed = line.trim();
  if (trimmed === '') return { type: 'blank', text: '' };

  const dashCount = (trimmed.match(/[─━]/g) || []).length;
  if (dashCount > 10 && dashCount / trimmed.length > 0.5) {
    return { type: 'rule', text: '' };
  }
  if (
    /ctx:\d+%/.test(trimmed) ||
    /\b(auto|manual) mode on\b/.test(trimmed) ||
    /^\S[\w.-]*\s*\|\s*\S[\w./-]*\s*\|/.test(trimmed)
  ) {
    return { type: 'statusfooter', text: line };
  }
  if (/^❯\s*$/.test(trimmed)) return { type: 'prompt-empty', text: '' };
  if (/^❯/.test(trimmed)) return { type: 'prompt', text: line };
  if (/^[⏺●]/.test(trimmed)) return { type: 'action', text: line };
  if (/^[✀-➿]/.test(trimmed)) return { type: 'status', text: line };
  if (/^※/.test(trimmed)) return { type: 'recap', text: line };
  return { type: 'text', text: line };
}

function formatScrollback(rawText) {
  const classified = (rawText || '').split('\n').map(classifyLine);

  const ruleIndices = [];
  classified.forEach((entry, i) => {
    if (entry.type === 'rule') ruleIndices.push(i);
  });

  let end;
  if (ruleIndices.length >= 2) {
    // The bottom of a live terminal is always [rule] [input box line] [rule]
    // [status bar / hint lines...] — cut at the first of that pair so any
    // unpredictable hint text after the second rule never leaks through.
    end = ruleIndices[ruleIndices.length - 2];
  } else {
    end = classified.length;
    const strippableAtEnd = new Set(['blank', 'rule', 'prompt-empty', 'statusfooter']);
    while (end > 0 && strippableAtEnd.has(classified[end - 1].type)) {
      end--;
    }
  }

  while (end > 0 && classified[end - 1].type === 'blank') {
    end--;
  }

  return classified.slice(0, end);
}

function findWorkspace(tree, workspaceId) {
  for (const win of tree.windows || []) {
    for (const ws of win.workspaces || []) {
      if (ws.id === workspaceId) return ws;
    }
  }
  return null;
}

function listTerminalSurfaces(tree, workspaceId) {
  const workspace = findWorkspace(tree, workspaceId);
  if (!workspace) {
    throw new WorkspaceNotFoundError(`No workspace found for id ${workspaceId}`);
  }
  const panes = workspace.panes || [];
  const pane = panes.find((p) => p.active) || panes[0];
  const surfaces = (pane && pane.surfaces) || [];
  const terminals = surfaces.filter((s) => s.type === 'terminal');
  if (!terminals.length) {
    throw new NoTerminalSurfaceError(`Workspace ${workspaceId} has no terminal surface`);
  }
  const selected = terminals.find((s) => s.id === pane?.selected_surface_id);
  const focused = selected || terminals[0];
  const tabs = terminals.map((s) => ({
    id: s.id,
    title: s.title || '(untitled)',
    isFocused: s.id === focused.id,
  }));
  return { tabs, focusedSurfaceId: focused.id };
}

function resolveSurfaceId(tabs, requestedSurfaceId, focusedSurfaceId) {
  if (requestedSurfaceId && tabs.some((t) => t.id === requestedSurfaceId)) {
    return requestedSurfaceId;
  }
  return focusedSurfaceId;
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
    const listOut = await run(['workspace', 'list', '--json', '--id-format', 'uuids']);
    const { workspaces = [] } = JSON.parse(listOut);
    const sessions = [];
    for (const ws of workspaces) {
      const statusOut = await run(['list-status', '--workspace', ws.id]);
      sessions.push({
        ref: ws.id,
        title: ws.custom_title || ws.title || ws.id,
        preview: ws.latest_conversation_message || '',
        updatedAt: ws.latest_submitted_at || null,
        status: parseStatus(statusOut),
      });
    }
    return sessions;
  }

  async function getSessionDetail(workspaceId, lines = 200, requestedSurfaceId = null) {
    const treeOut = await run(['tree', '--all', '--json', '--id-format', 'uuids']);
    const tree = JSON.parse(treeOut);
    const { tabs, focusedSurfaceId } = listTerminalSurfaces(tree, workspaceId);
    const surfaceId = resolveSurfaceId(tabs, requestedSurfaceId, focusedSurfaceId);
    const text = await run([
      'read-screen',
      '--workspace', workspaceId,
      '--surface', surfaceId,
      '--scrollback',
      '--lines', String(lines),
    ]);
    return {
      lines: formatScrollback(text),
      tabs,
      activeSurfaceId: surfaceId,
      options: parseMenuOptions(text),
    };
  }

  async function sendText(workspaceId, text, requestedSurfaceId = null) {
    const treeOut = await run(['tree', '--all', '--json', '--id-format', 'uuids']);
    const tree = JSON.parse(treeOut);
    const { tabs, focusedSurfaceId } = listTerminalSurfaces(tree, workspaceId);
    const surfaceId = resolveSurfaceId(tabs, requestedSurfaceId, focusedSurfaceId);
    await run(['send', '--workspace', workspaceId, '--surface', surfaceId, '--', `${text}\\n`]);
    return { ok: true };
  }

  async function stopSession(workspaceId, requestedSurfaceId = null) {
    const treeOut = await run(['tree', '--all', '--json', '--id-format', 'uuids']);
    const tree = JSON.parse(treeOut);
    const { tabs, focusedSurfaceId } = listTerminalSurfaces(tree, workspaceId);
    const surfaceId = resolveSurfaceId(tabs, requestedSurfaceId, focusedSurfaceId);
    await run(['send-key', '--workspace', workspaceId, '--surface', surfaceId, 'escape']);
    return { ok: true };
  }

  return { listSessions, getSessionDetail, sendText, stopSession };
}

module.exports = {
  parseStatus,
  parseMenuOptions,
  classifyLine,
  formatScrollback,
  listTerminalSurfaces,
  resolveSurfaceId,
  createCmuxClient,
  CmuxUnavailableError,
  WorkspaceNotFoundError,
  NoTerminalSurfaceError,
};
