#!/usr/bin/env node
'use strict';

const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const git = require('../lib/git');
const model = require('../lib/model');
const { Store, stateDir, readJson, writeJsonAtomic, pidAlive } = require('../lib/store');
const { refreshAnchors } = require('../lib/anchors');
const { formatReviews, formatThread } = require('../lib/format');
const { createApp, preferredPort } = require('../lib/server');
const { TermHub } = require('../lib/term');

const HELP = `meatreview — local GitHub-style review of the working tree diff

Usage: meatreview <command> [options]

Commands:
  claude [claude args...]             Run Claude Code mirrored into the browser's session panel
                                      (e.g. \`meatreview claude --continue\` to resume the last session)
  open [--base REF] [--no-browser]   Start the UI server for this repo (if needed) and open it
  serve [--port N]                    Run the UI server in the foreground
  stop                                Stop the UI server
  update                              Install the latest version from GitHub (same mode and directories)
  version                             Print the installed version
  status                              Server, listener and comment counts
  wait [--timeout SEC]                Block until a review is submitted in the UI, print it, exit
  show [--all]                        Print open threads (--all: include resolved)
  reply <thread> [--suggest-resolve] <text|->
                                      Reply to a thread as Claude ("-" reads the text from stdin).
                                      --suggest-resolve marks it as ready to resolve; only the
                                      reviewer resolves conversations.

Global options:
  --repo PATH   Repository to work with (default: current directory)
`;

function parseArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-') {
      opts._.push(arg);
    } else if (arg.startsWith('--')) {
      const [key, inline] = arg.slice(2).split('=', 2);
      if (['no-browser', 'all', 'resolve', 'suggest-resolve', 'help'].includes(key)) opts[key] = true;
      else opts[key] = inline !== undefined ? inline : argv[++i];
    } else if (arg === '-h') {
      opts.help = true;
    } else {
      opts._.push(arg);
    }
  }
  return opts;
}

function context(opts) {
  const info = git.repoInfo(path.resolve(opts.repo || process.cwd()));
  const dir = stateDir(info.gitDir);
  return { ...info, dir, store: new Store(dir) };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function serverInfo(ctx) {
  const info = readJson(path.join(ctx.dir, 'server.json'), null);
  return info && pidAlive(info.pid) ? info : null;
}

function ping(info) {
  return new Promise((resolve) => {
    const req = http.get({
      host: '127.0.0.1', port: info.port, path: '/api/ping',
      headers: { 'x-mr-token': info.token }, timeout: 1000,
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        try {
          resolve(res.statusCode === 200 ? JSON.parse(data) : null);
        } catch {
          resolve(null);
        }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

async function liveServer(ctx) {
  const info = serverInfo(ctx);
  if (!info) return null;
  const pong = await ping(info);
  return pong && pong.root === ctx.root ? info : null;
}

const uiUrl = (info, base) => `http://127.0.0.1:${info.port}/${base ? `?base=${encodeURIComponent(base)}` : ''}`;

const INSTALL_DIR = path.join(__dirname, '..');
const INSTALLER_URL = 'https://raw.githubusercontent.com/sanllier/MeatReviewer/master/install.sh';

// Stamp written by install.sh into the installed copy; a run from a clone has none.
function installedVersion() {
  try {
    return fs.readFileSync(path.join(INSTALL_DIR, '.meatreview-install'), 'utf8').trim();
  } catch {
    return null;
  }
}

function installInfo() {
  const stamp = installedVersion();
  if (!stamp) return null;
  return Object.fromEntries(stamp.split('\n').map((line) => line.split(/=(.*)/s, 2)).filter((kv) => kv.length === 2));
}

function cmdVersion() {
  const info = installInfo();
  console.log(info ? `${info.version || 'unknown'} (installed ${info.installed || '?'}, ${info.mode === 'skill' ? 'skill only' : 'full'})`
    : `running from a clone: ${INSTALL_DIR}`);
}

// Re-runs the latest installer from GitHub over this install, keeping its mode and directories.
async function cmdUpdate() {
  const info = installInfo();
  if (!info) {
    throw new Error(`${INSTALL_DIR} is a clone, not an install: update it with git pull, or install with\n`
      + `  curl -fsSL ${INSTALLER_URL} | sh`);
  }
  const res = await fetch(process.env.MEATREVIEW_INSTALLER_URL || INSTALLER_URL);
  if (!res.ok) throw new Error(`cannot download the installer: HTTP ${res.status}`);
  const script = await res.text();
  const mode = info.mode === 'skill' ? '--skill-only' : '--full';
  console.log(`Updating ${info.version || 'unknown'} (${mode.slice(2)})...`);
  const env = { ...process.env, SKILL_DIR: INSTALL_DIR, ...(info.bin_dir ? { BIN_DIR: info.bin_dir } : {}) };
  // The installer swaps this very directory; the running process has already loaded what it needs.
  const run = spawnSync('sh', ['-s', '--', mode], { input: script, env, stdio: ['pipe', 'inherit', 'inherit'], cwd: os.tmpdir() });
  if (run.status !== 0) throw new Error(`the installer failed (exit ${run.status})`);
  console.log('Review servers restart with the new version on the next `meatreview open`; '
    + 'the skill instructions apply from the next Claude Code session.');
}

async function ensureServer(ctx) {
  const running = await liveServer(ctx);
  if (running && running.termPort && (running.version ?? null) === installedVersion()) return running;
  if (running) {
    // A server from another install (or one without the terminal bridge) would serve this install's page
    // with its own code: replace it.
    process.kill(running.pid, 'SIGTERM');
    await sleep(300);
  }
  const log = fs.openSync(path.join(ctx.dir, 'server.log'), 'a');
  const child = spawn(process.execPath, [__filename, 'serve', '--repo', ctx.root], {
    detached: true, stdio: ['ignore', log, log],
  });
  child.unref();
  for (let i = 0; i < 60; i++) {
    await sleep(100);
    const info = serverInfo(ctx);
    if (info && info.pid === child.pid && await ping(info)) return info;
  }
  throw new Error(`Server did not start, see ${path.join(ctx.dir, 'server.log')}`);
}

async function cmdServe(ctx, opts) {
  const token = crypto.randomBytes(16).toString('hex');
  const term = new TermHub({ token });
  const termPort = await term.listen();
  const app = createApp({ root: ctx.root, dir: ctx.dir, store: ctx.store, token, term });
  const port = await app.listen(opts.port !== undefined ? Number(opts.port) : preferredPort(ctx.root));
  const infoFile = path.join(ctx.dir, 'server.json');
  writeJsonAtomic(infoFile, { pid: process.pid, port, termPort, token, version: installedVersion(), root: ctx.root, startedAt: new Date().toISOString() });
  const cleanup = () => {
    term.close();
    const info = readJson(infoFile, null);
    if (info && info.pid === process.pid) fs.rmSync(infoFile, { force: true });
    process.exit(0);
  };
  process.on('SIGTERM', cleanup);
  process.on('SIGINT', cleanup);
  console.log(`MeatReviewer for ${ctx.root}: http://127.0.0.1:${port}/`);
}

async function cmdOpen(ctx, opts) {
  const info = await ensureServer(ctx);
  const url = uiUrl(info, opts.base);
  if (!opts['no-browser']) spawnSync('open', [url]);
  console.log(url);
}

async function cmdStop(ctx) {
  const info = serverInfo(ctx);
  if (!info) return console.log('Server is not running.');
  process.kill(info.pid, 'SIGTERM');
  console.log(`Stopped server (pid ${info.pid}).`);
}

async function cmdStatus(ctx) {
  const info = await liveServer(ctx);
  const waiter = readJson(path.join(ctx.dir, 'waiter.json'), null);
  const s = ctx.store.read();
  const visible = s.threads.filter(model.isVisible);
  console.log(`Repository: ${ctx.root}`);
  console.log(`UI:         ${info ? uiUrl(info) : 'not running (meatreview open)'}`);
  console.log(`Listener:   ${waiter && pidAlive(waiter.pid) ? `meatreview wait (pid ${waiter.pid})` : 'none'}`);
  console.log(`Threads:    ${visible.filter((t) => t.status !== 'resolved').length} open, `
    + `${visible.filter((t) => t.status === 'resolved').length} resolved`);
  console.log(`Drafts:     ${model.pendingComments(s).length} pending comment(s) not yet submitted`);
  console.log(`Reviews:    ${s.reviews.filter((r) => !r.delivered).length} submitted but not yet picked up`);
}

async function cmdWait(ctx, opts) {
  const waiterFile = path.join(ctx.dir, 'waiter.json');
  const previous = readJson(waiterFile, null);
  if (previous && previous.pid !== process.pid && pidAlive(previous.pid)) {
    try {
      process.kill(previous.pid, 'SIGTERM');
    } catch {
      // Already gone.
    }
  }
  writeJsonAtomic(waiterFile, { pid: process.pid, startedAt: new Date().toISOString() });
  const release = () => {
    const info = readJson(waiterFile, null);
    if (info && info.pid === process.pid) fs.rmSync(waiterFile, { force: true });
  };
  process.on('SIGTERM', () => {
    release();
    console.log('MeatReviewer: this listener was stopped or replaced by another `meatreview wait`. '
      + 'Do not re-arm it unless the user asks.');
    process.exit(0);
  });
  process.on('SIGINT', () => { release(); process.exit(130); });

  const deadline = opts.timeout ? Date.now() + Number(opts.timeout) * 1000 : Infinity;
  for (;;) {
    if (ctx.store.read().reviews.some((r) => !r.delivered)) {
      refreshAnchors(ctx.root, ctx.store);
      const reviews = ctx.store.update((s) => model.takeUndelivered(s));
      if (reviews.length) {
        const info = await liveServer(ctx);
        release();
        console.log(formatReviews(ctx.root, ctx.store.read(), reviews, { url: info && uiUrl(info) }));
        return;
      }
    }
    if (Date.now() > deadline) {
      release();
      console.log('MeatReviewer: no review was submitted before the timeout. Run `meatreview wait` again to keep listening.');
      return;
    }
    await sleep(500);
  }
}

function cmdShow(ctx, opts) {
  refreshAnchors(ctx.root, ctx.store);
  const s = ctx.store.read();
  const threads = s.threads.filter((t) => model.isVisible(t) && (opts.all || t.status !== 'resolved'));
  if (!threads.length) return console.log(opts.all ? 'No threads.' : 'No open threads.');
  console.log(threads.map((t) => formatThread(ctx.root, t)).join('\n\n'));
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function cmdReply(ctx, opts) {
  const [threadId, ...rest] = opts._;
  if (!threadId || !rest.length) throw new Error('Usage: meatreview reply <thread> [--suggest-resolve] <text|->');
  const body = rest.length === 1 && rest[0] === '-' ? await readStdin() : rest.join(' ');
  // --resolve is accepted as an old spelling, but it only suggests: resolving is the reviewer's call.
  const suggestResolve = !!(opts['suggest-resolve'] || opts.resolve);
  const { thread } = ctx.store.update((s) => model.claudeReply(s, threadId, body, { suggestResolve }));
  console.log(`Replied to ${thread.id}${thread.resolveSuggested ? ' and suggested resolving it (the reviewer decides)' : ''}.`);
}

// Runs Claude Code inside a PTY (lib/ptyhost.py) that mirrors it to the server; the terminal works as usual.
async function cmdClaude(ctx, claudeArgs) {
  await ensureServer(ctx);
  const host = path.join(__dirname, '..', 'lib', 'ptyhost.py');
  const res = spawnSync('python3', [host, '--server-info', path.join(ctx.dir, 'server.json'), '--', 'claude', ...claudeArgs], {
    stdio: 'inherit',
  });
  if (res.error) throw new Error(`cannot start python3 (needed for the terminal bridge): ${res.error.message}`);
  process.exitCode = res.status ?? 1;
}

async function main() {
  const [command, ...argv] = process.argv.slice(2);
  // Everything after `claude` belongs to Claude Code itself, so it is not parsed here.
  if (command === 'claude') return cmdClaude(context({}), argv);
  const opts = parseArgs(argv);
  if (!command || command === 'help' || opts.help || command === '--help' || command === '-h') {
    process.stdout.write(HELP);
    return;
  }
  // These work anywhere, not only inside a git repository.
  if (command === 'update') return cmdUpdate();
  if (command === 'version' || command === '--version') return cmdVersion();
  const ctx = context(opts);
  switch (command) {
    case 'open': return cmdOpen(ctx, opts);
    case 'serve': return cmdServe(ctx, opts);
    case 'stop': return cmdStop(ctx);
    case 'status': return cmdStatus(ctx);
    case 'wait': return cmdWait(ctx, opts);
    case 'show': return cmdShow(ctx, opts);
    case 'reply': return cmdReply(ctx, opts);
    case 'resolve':
    case 'unresolve':
      throw new Error('Only the reviewer resolves conversations. Use `meatreview reply <thread> --suggest-resolve -` to suggest it.');
    default: throw new Error(`Unknown command: ${command}\n\n${HELP}`);
  }
}

main().catch((err) => {
  console.error(`meatreview: ${err.message}`);
  process.exit(1);
});
