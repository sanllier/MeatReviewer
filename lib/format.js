'use strict';

const { fileLines } = require('./anchors');

function location(thread) {
  const file = thread.side === 'old' ? thread.oldPath : thread.path;
  const range = thread.startLine !== thread.line ? `${thread.startLine}-${thread.line}` : `${thread.line}`;
  return `${file}:${range}`;
}

function sideNote(thread) {
  if (thread.detached) {
    return 'OUTDATED: the commented code is gone from the file; the snippet below is how it looked then';
  }
  if (thread.outdated) {
    return `OUTDATED: the commented line was edited since (it is line ${thread.line} now); the snippet below is how it looked then`;
  }
  if (thread.side === 'old') {
    return `left side: line of the base version (${(thread.baseSha || '').slice(0, 10)}), removed or changed in the working tree`;
  }
  return 'right side: current working tree';
}

function snippet(root, thread) {
  let rows;
  if (!thread.outdated) {
    const lines = fileLines(root, thread.side, thread.baseSha, thread.side === 'old' ? thread.oldPath : thread.path);
    if (lines) {
      rows = [];
      const from = Math.max(1, thread.startLine - 2);
      const to = Math.min(lines.length, thread.line + 1);
      for (let n = from; n <= to; n++) rows.push({ n, s: lines[n - 1] });
    }
  }
  if (!rows) {
    rows = (thread.snippet || []).slice();
  }
  const [start, end] = thread.outdated
    ? [thread.origStartLine, thread.origLine]
    : [thread.startLine, thread.line];
  const width = String(rows.reduce((m, r) => Math.max(m, r.n), 0)).length;
  return rows
    .map((r) => `${r.n >= start && r.n <= end ? '>' : ' '} ${String(r.n).padStart(width)} | ${r.s}`)
    .join('\n');
}

function indent(text, prefix) {
  return text.split('\n').map((l) => prefix + l).join('\n');
}

function formatThread(root, thread, { newIds = new Set() } = {}) {
  const out = [];
  const flags = [thread.status === 'resolved' ? 'resolved' : 'open'];
  if (thread.resolveSuggested) flags.push('you suggested resolving');
  out.push(`### Thread ${thread.id} — ${location(thread)} [${flags.join(', ')}]`);
  out.push(`(${sideNote(thread)})`);
  const code = snippet(root, thread);
  if (code) out.push('```', code, '```');
  for (const c of thread.comments) {
    if (c.pending) continue;
    const who = c.author === 'claude' ? 'claude' : 'reviewer';
    const mark = newIds.has(c.id) ? ' (NEW)' : '';
    out.push(`- ${who}${mark} [${c.id}]:`);
    out.push(indent(c.body, '    '));
  }
  return out.join('\n');
}

function formatReviews(root, state, reviews, { url } = {}) {
  const out = [];
  for (const review of reviews) {
    const ids = new Set(review.commentIds);
    const threads = state.threads.filter((t) => t.comments.some((c) => ids.has(c.id)));
    out.push(`## MeatReviewer review ${review.id} — ${threads.length} thread(s), submitted ${review.createdAt}`);
    out.push(`Repository: ${root}`);
    if (url) out.push(`UI: ${url}`);
    if (review.body) {
      out.push('', 'Summary from reviewer:', indent(review.body, '    '));
    }
    for (const thread of threads) {
      out.push('', formatThread(root, thread, { newIds: ids }));
    }
    out.push('');
  }
  out.push(
    '---',
    'Address every NEW comment. Then answer each thread:',
    "  meatreview reply <thread> [--suggest-resolve] - <<'EOF'",
    '  <what you changed, or your answer/question>',
    '  EOF',
    'Add --suggest-resolve when the comment is fully addressed (never for questions or disagreements).',
    'Only the reviewer resolves conversations; you cannot.',
    'Finally re-arm the listener: run `meatreview wait` in the background again.',
  );
  return out.join('\n');
}

module.exports = { formatThread, formatReviews, location };
