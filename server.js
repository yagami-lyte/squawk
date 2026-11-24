const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  createCmuxClient,
  CmuxUnavailableError,
  WorkspaceNotFoundError,
  NoTerminalSurfaceError,
} = require('./cmuxClient');

const PORT = Number(process.env.PORT) || 4287;
const PUBLIC_DIR = path.join(__dirname, 'public');
const cmux = createCmuxClient();

const { passcode } = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
const SESSION_COOKIE = 'squawk_session';
const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 90;
const validSessions = new Set();

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const cookies = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    cookies[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
  }
  return cookies;
}

function isAuthed(req) {
  const token = parseCookies(req)[SESSION_COOKIE];
  return Boolean(token && validSessions.has(token));
}

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

function sendJSON(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(data),
    'cache-control': 'no-store',
  });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function handleError(res, err) {
  if (err instanceof CmuxUnavailableError) {
    sendJSON(res, 503, { error: 'Lost signal to cmux — is the app running?' });
    return;
  }
  if (err instanceof WorkspaceNotFoundError || err instanceof NoTerminalSurfaceError) {
    sendJSON(res, 404, { error: err.message });
    return;
  }
  console.error(err);
  sendJSON(res, 500, { error: 'Unexpected error' });
}

function serveStatic(req, res, pathname) {
  const relative = pathname === '/' ? '/index.html' : pathname;
  const filePath = path.normalize(path.join(PUBLIC_DIR, relative));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(filePath);
    res.writeHead(200, {
      'content-type': CONTENT_TYPES[ext] || 'application/octet-stream',
      'cache-control': 'no-store',
    });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;

  try {
    if (pathname === '/api/login' && req.method === 'POST') {
      const raw = await readBody(req);
      let submitted = '';
      try {
        submitted = String(JSON.parse(raw || '{}').passcode || '');
      } catch {
        sendJSON(res, 400, { error: 'Invalid JSON body' });
        return;
      }
      if (submitted !== passcode) {
        sendJSON(res, 401, { error: 'Wrong passcode' });
        return;
      }
      const token = crypto.randomBytes(24).toString('hex');
      validSessions.add(token);
      res.setHeader(
        'set-cookie',
        `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_MAX_AGE_SECONDS}`
      );
      sendJSON(res, 200, { ok: true });
      return;
    }

    if (pathname.startsWith('/api/') && !isAuthed(req)) {
      sendJSON(res, 401, { error: 'Unauthorized' });
      return;
    }

    if (pathname === '/api/sessions' && req.method === 'GET') {
      sendJSON(res, 200, await cmux.listSessions());
      return;
    }

    const screenMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/screen$/);
    if (screenMatch && req.method === 'GET') {
      const ref = decodeURIComponent(screenMatch[1]);
      const lines = Number(url.searchParams.get('lines')) || 200;
      const surfaceId = url.searchParams.get('surface') || null;
      sendJSON(res, 200, await cmux.getSessionDetail(ref, lines, surfaceId));
      return;
    }

    const sendMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/send$/);
    if (sendMatch && req.method === 'POST') {
      const ref = decodeURIComponent(sendMatch[1]);
      const raw = await readBody(req);
      let text = '';
      let surfaceId = null;
      try {
        const body = JSON.parse(raw || '{}');
        text = String(body.text || '');
        surfaceId = body.surfaceId || null;
      } catch {
        sendJSON(res, 400, { error: 'Invalid JSON body' });
        return;
      }
      if (!text.trim()) {
        sendJSON(res, 400, { error: 'text is required' });
        return;
      }
      sendJSON(res, 200, await cmux.sendText(ref, text, surfaceId));
      return;
    }

    const stopMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/stop$/);
    if (stopMatch && req.method === 'POST') {
      const ref = decodeURIComponent(stopMatch[1]);
      const raw = await readBody(req);
      let surfaceId = null;
      try {
        surfaceId = JSON.parse(raw || '{}').surfaceId || null;
      } catch {
        sendJSON(res, 400, { error: 'Invalid JSON body' });
        return;
      }
      sendJSON(res, 200, await cmux.stopSession(ref, surfaceId));
      return;
    }

    if (req.method === 'GET') {
      serveStatic(req, res, pathname);
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  } catch (err) {
    handleError(res, err);
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Squawk listening on http://0.0.0.0:${PORT}`);
});
