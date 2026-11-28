'use strict';

const git = require('./git');

const SNIPPET_BEFORE = 3;

function fileLines(root, side, baseSha, rel) {
  return git.splitLines(git.readFileAt(root, side, baseSha, rel));
}

// Text of the anchor line plus a few lines before it: used to show the original code
// and to find the line again after the file has been edited.
function captureAnchor(root, { side, path, oldPath, line, startLine, baseSha }) {
  const lines = fileLines(root, side, baseSha, side === 'old' ? oldPath || path : path) || [];
  const from = Math.max(1, Math.min(startLine, line) - SNIPPET_BEFORE);
  const snippet = [];
  for (let n = from; n <= line && n <= lines.length; n++) snippet.push({ n, s: lines[n - 1] });
  return { lineText: lines[line - 1] ?? '', snippet };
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

// Computes where the new-side anchors are now. Returns [{id, line, startLine, outdated}] for changed threads.
function computeAnchorUpdates(root, state) {
  const cache = new Map();
  const updates = [];
  for (const thread of state.threads) {
    if (thread.side !== 'new' || thread.outdated) continue;
    if (!cache.has(thread.path)) cache.set(thread.path, fileLines(root, 'new', null, thread.path));
    const lines = cache.get(thread.path);
    const line = lines ? relocate(lines, thread) : null;
    if (line === null) {
      updates.push({ id: thread.id, outdated: true });
    } else if (line !== thread.line) {
      updates.push({ id: thread.id, line, startLine: Math.max(1, thread.startLine + (line - thread.line)) });
    }
  }
  return updates;
}

function applyAnchorUpdates(state, updates) {
  for (const u of updates) {
    const thread = state.threads.find((t) => t.id === u.id);
    if (!thread || thread.outdated) continue;
    if (u.outdated) {
      thread.outdated = true;
      thread.outdatedAt = new Date().toISOString();
    } else {
      thread.line = u.line;
      thread.startLine = u.startLine;
    }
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

module.exports = { captureAnchor, relocate, computeAnchorUpdates, applyAnchorUpdates, refreshAnchors, fileLines };
