'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const git = require('./git');
const model = require('./model');
const { captureAnchor, refreshAnchors } = require('./anchors');
const { readJson, pidAlive } = require('./store');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const STATIC_FILES = {
  '/app.js': 'application/javascript; charset=utf-8',
  '/style.css': 'text/css; charset=utf-8',
};
const MAX_BODY = 1024 * 1024;
const DIFF_CACHE_MS = 800;
const FILE_VIEW_LIMIT = 4 * 1024 * 1024; // bigger files are not shown whole in the browser
const ANCHOR_REFRESH_MS = 1000;

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new model.ModelError(413, 'Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new model.ModelError(400, 'Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function waiterStatus(dir) {
  const info = readJson(path.join(dir, 'waiter.json'), null);
  if (info && pidAlive(info.pid)) return { alive: true, pid: info.pid, since: info.startedAt };
  return { alive: false };
}

// The browser session panel is driven by `meatreview claude`, so the page offers it only when that command is
// on PATH (the full install). A skill-only install runs the CLI straight from the checkout and has no panel.
function cliOnPath() {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    try {
      fs.accessSync(path.join(dir, 'meatreview'), fs.constants.X_OK);
      return true;
    } catch {
      // Not in this directory.
    }
  }
  return false;
}

function createApp({ root, dir, store, token, term = null }) {
  let port = null;
  const diffCache = new Map();
  let lastAnchorRefresh = 0;

  const diffInFlight = new Map();
  const realRoot = fs.promises.realpath(root);

  // Async on purpose: git runs in child processes, so the event loop (and the live terminal relay) never stalls.
  async function computeDiff(baseParam, context) {
    const key = `${baseParam}|${context}`;
    const cached = diffCache.get(key);
    if (cached && Date.now() - cached.at < DIFF_CACHE_MS) return cached.data;
    if (diffInFlight.has(key)) return diffInFlight.get(key);
    const job = (async () => {
      const info = await git.repoInfoAsync(root);
      const defaultBase = await git.defaultBaseAsync(root, info.branch);
      const baseRef = baseParam || defaultBase;
      const base = await git.resolveBaseAsync(root, baseRef);
      const { patch, skipped } = await git.diffTextAsync(root, base.sha, context);
      const files = git.parsePatch(patch);
      // The UI needs the new-side length to offer "expand down" below the last hunk.
      await Promise.all(files.map(async (file) => {
        if (file.binary || file.status === 'deleted') return;
        const content = await fs.promises.readFile(path.join(root, file.path), 'utf8').catch(() => null);
        const lines = git.splitLines(content);
        if (lines) file.lineCount = lines.length;
      }));
      const data = {
        root,
        name: path.basename(root),
        branch: info.branch,
        head: info.head,
        base: baseRef,
        defaultBase,
        baseSha: base.sha,
        viaMergeBase: base.viaMergeBase,
        context,
        hash: crypto.createHash('sha1').update(`${base.sha}\n${patch}`).digest('hex'),
        files,
        skipped,
      };
      diffCache.clear();
      diffCache.set(key, { at: Date.now(), data });
      return data;
    })().finally(() => diffInFlight.delete(key));
    diffInFlight.set(key, job);
    return job;
  }

  function currentState(since) {
    if (Date.now() - lastAnchorRefresh > ANCHOR_REFRESH_MS) {
      lastAnchorRefresh = Date.now();
      refreshAnchors(root, store);
    }
    const state = store.read();
    const waiter = waiterStatus(dir);
    if (since !== null && since !== '' && Number(since) === state.version) return { unchanged: true, version: state.version, waiter };
    return { ...state, waiter };
  }

  function newThread(s, body) {
    const anchor = {
      path: body.path,
      oldPath: body.oldPath,
      side: body.side,
      line: body.line,
      startLine: body.startLine ?? body.line,
      baseSha: body.baseSha,
    };
    Object.assign(anchor, captureAnchor(root, anchor));
    const thread = model.createThread(s, anchor);
    const comment = model.addComment(s, thread, { author: 'user', body: body.body, pending: true });
    return { thread, comment };
  }

  const routes = [
    ['GET', /^\/api\/ping$/, () => ({ ok: true, root, pid: process.pid })],
    ['GET', /^\/api\/refs$/, () => ({ refs: git.listRefs(root) })],
    ['GET', /^\/api\/diff$/, async (req, url) => {
      const context = Math.max(0, Math.min(100000, parseInt(url.searchParams.get('ctx') || '3', 10) || 0));
      const data = await computeDiff(url.searchParams.get('base') || '', context);
      if (url.searchParams.get('known') === data.hash) return { unchanged: true, hash: data.hash };
      return data;
    }],
    ['GET', /^\/api\/state$/, (req, url) => currentState(url.searchParams.get('since'))],
    ['GET', /^\/api\/files$/, async (req, url) => {
      const files = await git.listFilesAsync(root);
      const hash = crypto.createHash('sha1').update(files.join('\0')).digest('hex');
      if (url.searchParams.get('known') === hash) return { unchanged: true, hash };
      return { files, hash };
    }],
    ['GET', /^\/api\/file$/, async (req, url) => {
      // Resolve symlinks too: a link inside the repository must not expose files outside it.
      const rel = url.searchParams.get('path') || '';
      const real = git.insideRoot(root, rel) && await fs.promises.realpath(path.join(root, rel)).catch(() => null);
      const abs = real && git.insideRoot(await realRoot, path.relative(await realRoot, real)) && real;
      if (real && !abs) throw new model.ModelError(404, 'The file links outside the repository');
      const stat = abs && await fs.promises.stat(abs).catch(() => null);
      if (!stat || !stat.isFile()) throw new model.ModelError(404, 'File not found in the working tree');
      if (stat.size > FILE_VIEW_LIMIT) return { lines: null, tooLarge: true, size: stat.size };
      const buf = await fs.promises.readFile(abs);
      if (buf.subarray(0, 8000).includes(0)) return { lines: null, binary: true, size: stat.size };
      return { lines: git.splitLines(buf.toString('utf8')) };
    }],
    ['POST', /^\/api\/threads$/, (req, url, body) => store.update((s) => {
      const { thread, comment } = newThread(s, body);
      const review = body.submit ? model.submitReview(s, { onlyCommentIds: [comment.id] }) : null;
      return { thread, review };
    })],
    ['POST', /^\/api\/threads\/([\w-]+)\/comments$/, (req, url, body, [id]) => store.update((s) => {
      const thread = model.findThread(s, id);
      const comment = model.addComment(s, thread, { author: 'user', body: body.body, pending: true });
      const review = body.submit ? model.submitReview(s, { onlyCommentIds: [comment.id] }) : null;
      return { comment, review };
    })],
    ['POST', /^\/api\/threads\/([\w-]+)\/resolve$/, (req, url, body, [id]) => store.update((s) => ({
      thread: model.setResolved(s, id, body.resolved !== false, 'user'),
    }))],
    ['POST', /^\/api\/threads\/delete$/, (req, url, body) => store.update((s) => ({
      deleted: model.deleteThreads(s, body.ids),
    }))],
    ['PATCH', /^\/api\/comments\/([\w-]+)$/, (req, url, body, [id]) => store.update((s) => ({
      comment: model.editComment(s, id, body.body),
    }))],
    ['DELETE', /^\/api\/comments\/([\w-]+)$/, (req, url, body, [id]) => store.update((s) => {
      model.deleteComment(s, id);
      return { ok: true };
    })],
    ['POST', /^\/api\/term\/input$/, (req, url, body) => {
      if (typeof body.data !== 'string' || !body.data) throw new model.ModelError(400, 'data is required');
      if (!term || !term.input(body.data)) throw new model.ModelError(409, 'No live Claude session: start it with `meatreview claude`');
      return { ok: true };
    }],
    ['POST', /^\/api\/reviews$/, (req, url, body) => store.update((s) => ({
      review: model.submitReview(s, { body: body.body }),
    }))],
  ];

  function hostAllowed(host) {
    return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    // DNS-rebinding guard: only accept requests addressed to the loopback host itself.
    if (!hostAllowed(req.headers.host)) return sendJson(res, 403, { error: 'Forbidden host' });

    if (req.method === 'GET' && url.pathname === '/') {
      const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8').replace('__MR_TOKEN__', token)
        .replace('__MR_PANEL__', cliOnPath() ? '1' : '0');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(html);
    }
    if (req.method === 'GET' && STATIC_FILES[url.pathname]) {
      res.writeHead(200, { 'content-type': STATIC_FILES[url.pathname], 'cache-control': 'no-store' });
      return res.end(fs.readFileSync(path.join(PUBLIC_DIR, url.pathname)));
    }
    if (!url.pathname.startsWith('/api/')) return sendJson(res, 404, { error: 'Not found' });
    // A custom header cannot be sent cross-origin without a CORS preflight, which we never approve.
    if (req.headers['x-mr-token'] !== token) return sendJson(res, 403, { error: 'Bad token' });
    if (req.method === 'GET' && url.pathname === '/api/term/stream') {
      if (!term) return sendJson(res, 404, { error: 'Terminal bridge is not enabled' });
      return term.subscribe(res);
    }

    for (const [method, pattern, fn] of routes) {
      if (req.method !== method) continue;
      const m = pattern.exec(url.pathname);
      if (!m) continue;
      const body = method === 'GET' ? {} : await readBody(req);
      return sendJson(res, 200, await fn(req, url, body, m.slice(1)));
    }
    return sendJson(res, 404, { error: 'Not found' });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      const status = err.status && err.status >= 400 && err.status < 600 ? err.status : 500;
      if (status === 500) console.error(err);
      if (!res.headersSent) sendJson(res, status, { error: err.message });
    });
  });

  return {
    server,
    listen(preferredPort) {
      const tryListen = (p) => new Promise((resolve, reject) => {
        const onError = (err) => {
          server.off('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          server.off('error', onError);
          resolve(server.address().port);
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(p, '127.0.0.1');
      });
      return tryListen(preferredPort)
        .catch((err) => {
          if (err.code !== 'EADDRINUSE' || preferredPort === 0) throw err;
          return tryListen(0);
        })
        .then((p) => {
          port = p;
          return p;
        });
    },
  };
}

// A stable per-repo port keeps the browser tab URL valid across server restarts.
function preferredPort(root) {
  const hash = crypto.createHash('sha1').update(root).digest().readUInt16BE(0);
  return 47000 + (hash % 2000);
}

module.exports = { createApp, preferredPort, waiterStatus };
