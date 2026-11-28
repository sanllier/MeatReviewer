'use strict';

// Terminal hub: `meatreview claude` wrappers (lib/ptyhost.py) connect here over local TCP and stream the
// session's raw PTY output; browsers subscribe to it and send keystrokes back.

const net = require('node:net');

const BUFFER_LIMIT = 4 * 1024 * 1024;
const PING_MS = 15000;

class TermHub {
  constructor({ token }) {
    this.token = token;
    this.sessions = new Map(); // key -> session
    this.viewers = new Set(); // writable NDJSON streams
    this.server = null;
    this.port = null;
    this.ping = null;
  }

  listen() {
    this.server = net.createServer((sock) => this.accept(sock));
    this.ping = setInterval(() => this.broadcast({ type: 'ping' }), PING_MS);
    this.ping.unref();
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => {
        this.port = this.server.address().port;
        resolve(this.port);
      });
    });
  }

  // The session shown in the browser: the newest live one, else the newest finished one.
  current() {
    const all = [...this.sessions.values()].sort((a, b) => b.startedAt - a.startedAt);
    return all.find((s) => s.alive) || all[0] || null;
  }

  describe(session) {
    if (!session) return null;
    const { key, pid, cols, rows, cwd, cmd, alive, exitCode } = session;
    return { key, pid, cols, rows, cwd, cmd, alive, exitCode };
  }

  accept(sock) {
    let session = null;
    let pending = '';
    sock.setEncoding('utf8');
    sock.on('data', (chunk) => {
      pending += chunk;
      let nl;
      while ((nl = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, nl);
        pending = pending.slice(nl + 1);
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (!session) {
          if (msg.t !== 'hello' || msg.token !== this.token || typeof msg.key !== 'string') {
            sock.destroy();
            return;
          }
          session = this.open(sock, msg);
          continue;
        }
        this.handle(session, msg);
      }
    });
    sock.on('close', () => {
      if (session && session.sock === sock) {
        session.sock = null;
        if (session.alive) {
          // The wrapper went away without an exit message (killed): treat it as finished.
          session.alive = false;
          this.broadcast({ type: 'exit', key: session.key, code: null });
        }
      }
    });
    sock.on('error', () => {});
  }

  open(sock, hello) {
    const previous = this.sessions.get(hello.key);
    if (previous && previous.sock) previous.sock.destroy();
    // A reconnecting wrapper replays its recent output, so the buffer starts fresh.
    const session = {
      key: hello.key,
      sock,
      pid: hello.pid,
      cols: hello.cols,
      rows: hello.rows,
      cwd: hello.cwd,
      cmd: hello.cmd,
      alive: true,
      exitCode: null,
      startedAt: previous ? previous.startedAt : Date.now(),
      chunks: [],
      size: 0,
    };
    this.sessions.set(session.key, session);
    for (const [key, s] of this.sessions) {
      if (!s.alive && key !== session.key && this.sessions.size > 5) this.sessions.delete(key);
    }
    if (this.current() === session) this.broadcast({ type: 'session', session: this.describe(session) });
    return session;
  }

  handle(session, msg) {
    if (msg.t === 'out' && typeof msg.d === 'string') {
      const data = Buffer.from(msg.d, 'base64');
      session.chunks.push(data);
      session.size += data.length;
      while (session.size > BUFFER_LIMIT && session.chunks.length > 1) session.size -= session.chunks.shift().length;
      if (this.current() === session) this.broadcast({ type: 'out', key: session.key, d: msg.d });
    } else if (msg.t === 'size') {
      session.cols = msg.cols;
      session.rows = msg.rows;
      if (this.current() === session) this.broadcast({ type: 'size', key: session.key, cols: msg.cols, rows: msg.rows });
    } else if (msg.t === 'exit') {
      session.alive = false;
      session.exitCode = msg.code;
      this.broadcast({ type: 'exit', key: session.key, code: msg.code });
      const next = this.current();
      if (next !== session) this.broadcast({ type: 'session', session: this.describe(next) });
    }
  }

  input(data, key = null) {
    const session = key ? this.sessions.get(key) : this.current();
    if (!session || !session.alive || !session.sock) return false;
    session.sock.write(`${JSON.stringify({ t: 'in', d: Buffer.from(data, 'utf8').toString('base64') })}\n`);
    return true;
  }

  // Streams NDJSON events to one browser: the current session, its buffered output, then live events.
  subscribe(res) {
    res.writeHead(200, {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'cache-control': 'no-store',
      'x-accel-buffering': 'no',
    });
    const session = this.current();
    this.write(res, { type: 'session', session: this.describe(session) });
    if (session && session.size) {
      this.write(res, { type: 'out', key: session.key, d: Buffer.concat(session.chunks).toString('base64'), replay: true });
    }
    this.viewers.add(res);
    res.on('close', () => this.viewers.delete(res));
  }

  write(res, event) {
    res.write(`${JSON.stringify(event)}\n`);
  }

  broadcast(event) {
    for (const res of this.viewers) this.write(res, event);
  }

  close() {
    clearInterval(this.ping);
    for (const res of this.viewers) res.end();
    if (this.server) this.server.close();
  }
}

module.exports = { TermHub };
