'use strict';

const git = require('./git');

const SNIPPET_BEFORE = 3;
const CONTEXT_AFTER = 2;

function fileLines(root, side, baseSha, rel) {
  return git.splitLines(git.readFileAt(root, side, baseSha, rel));
}

// Text of the anchor line plus a few lines before and after it: used to show the original code
// and to find the line again after the file has been edited.
function captureAnchor(root, { side, path, oldPath, line, startLine, baseSha }) {
  const lines = fileLines(root, side, baseSha, side === 'old' ? oldPath || path : path) || [];
  const from = Math.max(1, Math.min(startLine, line) - SNIPPET_BEFORE);
  const snippet = [];
  for (let n = from; n <= line && n <= lines.length; n++) snippet.push({ n, s: lines[n - 1] });
  return { lineText: lines[line - 1] ?? '', snippet, after: lines.slice(line, line + CONTEXT_AFTER) };
}

// New line number of the anchor in `lines`, or null when the code it pointed at is gone.
function relocate(lines, thread) {
  const want = thread.lineText;
  const original = thread.line - 1;
  if (lines[original] === want) return thread.line;

  const before = (thread.snippet || []).filter((x) => x.n < thread.origLine).map((x) => x.s);
  const trivial = want.trim().length <= 3;
  let best = null;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] !== want) continue;
    let context = 0;
    for (let k = 1; k <= before.length && i - k >= 0; k++) {
      if (lines[i - k] !== before[before.length - k]) break;
      context++;
    }
    // A bare "}" or blank line matches everywhere: demand surrounding context for those.
    if (trivial && context === 0) continue;
    const score = context * 1e6 - Math.abs(i - original);
    if (!best || score > best.score) best = { i, score };
  }
  return best ? best.i + 1 : null;
}

// Line number of the anchor when its text was edited in place: the lines right before it (and, for threads
// that recorded them, right after it) are still there unchanged. Null when that cannot be told, e.g. the
// surroundings changed too, or the line was deleted (then the line after it takes its place, which the
// after-context rules out).
function findEdited(lines, thread) {
  const before = (thread.snippet || []).filter((x) => x.n < thread.origLine).map((x) => x.s);
  const after = thread.after || [];
  if (![...before, ...after].some((s) => s.trim().length > 3)) return null;
  let best = null;
  for (let i = 0; i < lines.length; i++) {
    let ok = true;
    for (let k = 1; ok && k <= before.length; k++) ok = lines[i - k] === before[before.length - k];
    for (let k = 0; ok && k < after.length; k++) ok = lines[i + 1 + k] === after[k];
    if (!ok) continue;
    const distance = Math.abs(i - (thread.line - 1));
    if (!best || distance < best.distance) best = { i, distance };
  }
  return best ? best.i + 1 : null;
}

// Where each new-side anchor is now. A thread stays on its line while the line can be found: as is (it may
// have moved), or edited in place (then it is outdated: the code changed after the comment). Only when the
// line cannot be found at all is the thread detached from the diff.
// Returns [{id, line, startLine, outdated, detached}] for the threads whose placement changed.
function computeAnchorUpdates(root, state) {
  const cache = new Map();
  const updates = [];
  for (const thread of state.threads) {
    if (thread.side !== 'new') continue;
    if (!cache.has(thread.path)) cache.set(thread.path, fileLines(root, 'new', null, thread.path));
    const lines = cache.get(thread.path);
    let line = lines ? relocate(lines, thread) : null;
    let outdated = false;
    if (line === null && lines) {
      line = findEdited(lines, thread);
      outdated = true;
    }
    if (line === null) {
      if (!thread.detached) updates.push({ id: thread.id, detached: true, outdated: true });
    } else if (line !== thread.line || outdated !== !!thread.outdated || thread.detached) {
      updates.push({ id: thread.id, line, startLine: Math.max(1, thread.startLine + (line - thread.line)), outdated, detached: false });
    }
  }
  return updates;
}

function applyAnchorUpdates(state, updates) {
  for (const u of updates) {
    const thread = state.threads.find((t) => t.id === u.id);
    if (!thread) continue;
    if (!u.detached) {
      thread.line = u.line;
      thread.startLine = u.startLine;
    }
    thread.detached = !!u.detached;
    if (u.outdated && !thread.outdated) thread.outdatedAt = new Date().toISOString();
    if (!u.outdated) delete thread.outdatedAt;
    thread.outdated = !!u.outdated;
  }
}

// Re-anchors threads in the store; writes only when something moved.
function refreshAnchors(root, store) {
  const updates = computeAnchorUpdates(root, store.read());
  if (updates.length) {
    store.update((s) => applyAnchorUpdates(s, computeAnchorUpdates(root, s)));
  }
  return updates.length;
}

module.exports = { captureAnchor, relocate, findEdited, computeAnchorUpdates, applyAnchorUpdates, refreshAnchors, fileLines };
