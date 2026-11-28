'use strict';

const fs = require('node:fs');
const path = require('node:path');

const sleepCell = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms) => Atomics.wait(sleepCell, 0, 0, ms);

const LOCK_TIMEOUT_MS = 5000;
const LOCK_STALE_MS = 10000;

function emptyState() {
  return { version: 0, counters: {}, threads: [], reviews: [] };
}

function stateDir(gitDir) {
  const dir = path.join(gitDir, 'meatreview');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function withLock(dir, fn) {
  const lock = path.join(dir, 'lock');
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) {
          fs.rmdirSync(lock);
          continue;
        }
      } catch {
        // Lock vanished between calls: just retry.
      }
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${lock}`);
      sleepSync(15);
    }
  }
  try {
    return fn();
  } finally {
    try {
      fs.rmdirSync(lock);
    } catch {
      // Already removed as stale by someone else.
    }
  }
}

function writeJsonAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw err;
  }
}

class Store {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'state.json');
  }

  read() {
    return readJson(this.file, emptyState());
  }

  // fn mutates the state in place; its return value is passed through.
  update(fn) {
    return withLock(this.dir, () => {
      const state = this.read();
      const result = fn(state);
      state.version += 1;
      writeJsonAtomic(this.file, state);
      return result;
    });
  }
}

function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

module.exports = { Store, stateDir, readJson, writeJsonAtomic, pidAlive, emptyState };
