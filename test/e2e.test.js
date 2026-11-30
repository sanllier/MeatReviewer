'use strict';

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { test } = require('node:test');

const { tempRepo } = require('./helpers');

const CLI = path.join(__dirname, '..', 'bin', 'meatreview.js');

function cli(cwd, args, input) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', input });
}

function request(port, method, urlPath, { token, body, host } = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({
      host: '127.0.0.1', port, method, path: urlPath,
      headers: {
        host: host || `127.0.0.1:${port}`,
        ...(token ? { 'x-mr-token': token } : {}),
        ...(data ? { 'content-type': 'application/json' } : {}),
      },
    }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          // HTML page.
        }
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function waitFor(fn, ms = 5000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}

test('full loop: comment in UI API → wait prints it → claude replies → UI sees reply', async (t) => {
  const repo = tempRepo();
  repo.write('Sources/App.swift', 'import UIKit\n\nfinal class App {\n    let name = "a"\n}\n');
  repo.git('add', '.');
  repo.git('commit', '-qm', 'init');
  repo.write('Sources/App.swift', 'import UIKit\n\nfinal class App {\n    let name = "b"\n    let count = 1\n}\n');

  const server = spawn(process.execPath, [CLI, 'serve', '--port', '0'], { cwd: repo.dir, stdio: 'ignore' });
  t.after(() => {
    server.kill();
    repo.cleanup();
  });
  const infoFile = path.join(repo.dir, '.git', 'meatreview', 'server.json');
  const info = await waitFor(() => fs.existsSync(infoFile) && JSON.parse(fs.readFileSync(infoFile, 'utf8')));
  const { port, token } = info;

  // Security: wrong host or missing token are rejected; the page carries the token.
  assert.equal((await request(port, 'GET', '/api/state', { token, host: 'evil.example:80' })).status, 403);
  assert.equal((await request(port, 'GET', '/api/state')).status, 403);
  assert.match((await request(port, 'GET', '/')).text, new RegExp(token));

  const diff = (await request(port, 'GET', '/api/diff?base=HEAD', { token })).json;
  assert.equal(diff.files.length, 1);
  assert.equal(diff.files[0].path, 'Sources/App.swift');
  const unchanged = (await request(port, 'GET', `/api/diff?base=HEAD&known=${diff.hash}`, { token })).json;
  assert.equal(unchanged.unchanged, true);

  const created = await request(port, 'POST', '/api/threads', {
    token,
    body: { path: 'Sources/App.swift', side: 'new', line: 5, startLine: 4, body: 'Зачем `count`?', baseSha: diff.baseSha },
  });
  assert.equal(created.status, 200);
  const threadId = created.json.thread.id;
  assert.equal(created.json.thread.lineText, '    let count = 1');

  // Drafts are not visible to Claude.
  assert.match(cli(repo.dir, ['show']).stdout, /No open threads/);

  const waiter = spawn(process.execPath, [CLI, 'wait'], { cwd: repo.dir });
  let waitOut = '';
  waiter.stdout.on('data', (c) => { waitOut += c; });
  const waiterExit = new Promise((resolve) => waiter.on('exit', resolve));
  await waitFor(() => fs.existsSync(path.join(repo.dir, '.git', 'meatreview', 'waiter.json')));
  const state = (await request(port, 'GET', '/api/state', { token })).json;
  assert.equal(state.waiter.alive, true);

  const submitted = await request(port, 'POST', '/api/reviews', { token, body: { body: 'В целом ок' } });
  assert.equal(submitted.status, 200);
  assert.equal(await waiterExit, 0);
  assert.match(waitOut, /review r\d+/);
  assert.match(waitOut, /Sources\/App\.swift:4-5/);
  assert.match(waitOut, /> 5 \|     let count = 1/);
  assert.match(waitOut, /reviewer \(NEW\)/);
  assert.match(waitOut, /Зачем `count`\?/);
  assert.match(waitOut, /В целом ок/);

  const reply = cli(repo.dir, ['reply', threadId, '--suggest-resolve', '-'], 'Убрал, не нужен.\n');
  assert.equal(reply.status, 0, reply.stderr);
  const denied = cli(repo.dir, ['resolve', threadId]);
  assert.notEqual(denied.status, 0, 'Claude cannot resolve conversations');

  const after = (await request(port, 'GET', '/api/state', { token })).json;
  const thread = after.threads.find((x) => x.id === threadId);
  assert.equal(thread.status, 'open');
  assert.equal(thread.resolveSuggested, true);
  assert.equal(thread.comments.at(-1).author, 'claude');
  assert.equal(thread.comments.at(-1).body, 'Убрал, не нужен.');
  assert.equal(after.reviews[0].delivered, true);

  // The commented line disappears → thread becomes outdated.
  repo.write('Sources/App.swift', 'import UIKit\n\nfinal class App {\n    let name = "b"\n}\n');
  await new Promise((r) => setTimeout(r, 1100));
  const outdated = (await request(port, 'GET', '/api/state', { token })).json;
  assert.equal(outdated.threads.find((x) => x.id === threadId).outdated, true);
});

test('a second wait replaces the first one', async (t) => {
  const repo = tempRepo();
  t.after(repo.cleanup);
  repo.write('a.txt', 'x\n');
  const first = spawn(process.execPath, [CLI, 'wait'], { cwd: repo.dir });
  let firstOut = '';
  first.stdout.on('data', (c) => { firstOut += c; });
  const firstExit = new Promise((resolve) => first.on('exit', resolve));
  await waitFor(() => fs.existsSync(path.join(repo.dir, '.git', 'meatreview', 'waiter.json')));
  const second = cli(repo.dir, ['wait', '--timeout', '1']);
  assert.equal(await firstExit, 0);
  assert.match(firstOut, /replaced by another/);
  assert.match(second.stdout, /no review was submitted/);
});

function readStream(port, token, onEvent) {
  const req = http.get({ host: '127.0.0.1', port, path: '/api/term/stream', headers: { 'x-mr-token': token } }, (res) => {
    let buf = '';
    res.setEncoding('utf8');
    res.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line) onEvent(JSON.parse(line));
      }
    });
  });
  req.on('error', () => {});
  return req;
}

test('terminal bridge: PTY output reaches the browser stream and browser input reaches the program', async (t) => {
  const repo = tempRepo();
  const server = spawn(process.execPath, [CLI, 'serve', '--port', '0'], { cwd: repo.dir, stdio: 'ignore' });
  const infoFile = path.join(repo.dir, '.git', 'meatreview', 'server.json');
  const info = await waitFor(() => fs.existsSync(infoFile) && JSON.parse(fs.readFileSync(infoFile, 'utf8')));
  assert.ok(info.termPort, 'server publishes the terminal bridge port');

  const host = path.join(__dirname, '..', 'lib', 'ptyhost.py');
  const program = spawn('python3', [host, '--server-info', infoFile, '--', 'bash', '-c', 'echo ready; read x; echo got:$x'], {
    cwd: repo.dir, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let local = '';
  program.stdout.on('data', (c) => { local += c; });
  const programExit = new Promise((resolve) => program.on('exit', resolve));

  let streamed = '';
  const events = [];
  const stream = readStream(info.port, info.token, (ev) => {
    events.push(ev.type);
    if (ev.type === 'out') streamed += Buffer.from(ev.d, 'base64').toString('utf8');
  });
  t.after(() => {
    stream.destroy();
    program.kill();
    server.kill();
    repo.cleanup();
  });

  await waitFor(() => streamed.includes('ready'), 8000);
  const sent = await request(info.port, 'POST', '/api/term/input', { token: info.token, body: { data: 'world\r' } });
  assert.equal(sent.status, 200, JSON.stringify(sent.json));
  await waitFor(() => streamed.includes('got:world'), 8000);
  assert.equal(await programExit, 0);
  assert.match(local, /ready[\s\S]*got:world/, 'the local terminal sees the same output');
  await waitFor(() => events.includes('exit'), 8000);

  const late = await request(info.port, 'POST', '/api/term/input', { token: info.token, body: { data: 'x' } });
  assert.equal(late.status, 409, 'no live session after the program exits');
});

test('all files mode: the directory listing and whole-file reads stay inside the repository', async (t) => {
  const repo = tempRepo();
  repo.write('a.txt', 'one\ntwo\n');
  repo.write('lib/b.js', 'x\n');
  repo.write('.gitignore', 'ignored.log\n');
  repo.write('ignored.log', 'nope\n');
  fs.writeFileSync(path.join(repo.dir, 'bin.dat'), Buffer.from([1, 0, 2]));
  repo.git('add', '.');
  repo.git('commit', '-qm', 'init');
  repo.write('new.txt', 'fresh\n');
  const outside = path.join(path.dirname(repo.dir), `${path.basename(repo.dir)}-outside.txt`);
  fs.writeFileSync(outside, 'secret\n');
  fs.symlinkSync(outside, path.join(repo.dir, 'link.txt'));

  const server = spawn(process.execPath, [CLI, 'serve', '--port', '0'], { cwd: repo.dir, stdio: 'ignore' });
  t.after(() => {
    server.kill();
    repo.cleanup();
    fs.rmSync(outside, { force: true });
  });
  const infoFile = path.join(repo.dir, '.git', 'meatreview', 'server.json');
  const { port, token } = await waitFor(() => fs.existsSync(infoFile) && JSON.parse(fs.readFileSync(infoFile, 'utf8')));

  const listing = (await request(port, 'GET', '/api/files', { token })).json;
  assert.deepEqual(listing.files, ['.gitignore', 'a.txt', 'bin.dat', 'lib/b.js', 'link.txt', 'new.txt']);
  assert.equal((await request(port, 'GET', `/api/files?known=${listing.hash}`, { token })).json.unchanged, true);

  const read = async (p) => request(port, 'GET', `/api/file?path=${encodeURIComponent(p)}`, { token });
  assert.deepEqual((await read('a.txt')).json.lines, ['one', 'two']);
  assert.equal((await read('bin.dat')).json.binary, true);
  assert.equal((await read('link.txt')).status, 404);
  assert.equal((await read('../' + path.basename(outside))).status, 404);
  assert.equal((await read('lib')).status, 404);
});

test('the session panel is offered only when the `meatreview` command is on PATH (full install)', async (t) => {
  const repo = tempRepo();
  repo.write('a.txt', 'one\n');
  repo.git('add', '.');
  repo.git('commit', '-qm', 'init');
  const binDir = fs.mkdtempSync(path.join(path.dirname(repo.dir), 'meatreview-bin-'));
  fs.symlinkSync(CLI, path.join(binDir, 'meatreview'));
  t.after(() => {
    repo.cleanup();
    fs.rmSync(binDir, { recursive: true, force: true });
  });
  const infoFile = path.join(repo.dir, '.git', 'meatreview', 'server.json');
  const panelFlag = async (PATH) => {
    fs.rmSync(infoFile, { force: true });
    const server = spawn(process.execPath, [CLI, 'serve', '--port', '0'], { cwd: repo.dir, stdio: 'ignore', env: { ...process.env, PATH } });
    try {
      const { port } = await waitFor(() => fs.existsSync(infoFile) && JSON.parse(fs.readFileSync(infoFile, 'utf8')));
      const page = (await request(port, 'GET', '/')).text;
      return /<meta name="mr-session-panel" content="(\d)">/.exec(page)[1];
    } finally {
      server.kill();
      await new Promise((r) => server.once('exit', r));
    }
  };
  assert.equal(await panelFlag('/usr/bin:/bin'), '0', 'skill-only install: no command on PATH, no panel');
  assert.equal(await panelFlag(`${binDir}:/usr/bin:/bin`), '1', 'full install: the command is on PATH');
});
