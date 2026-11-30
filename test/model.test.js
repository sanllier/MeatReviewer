'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');

const model = require('../lib/model');
const { relocate, findEdited, computeAnchorUpdates, applyAnchorUpdates } = require('../lib/anchors');
const { emptyState } = require('../lib/store');
const { tempRepo } = require('./helpers');

function thread(s, extra = {}) {
  return model.createThread(s, { path: 'a.swift', side: 'new', line: 3, lineText: 'let c = 3', ...extra });
}

test('review flow: drafts stay private until submitted, then are delivered once', () => {
  const s = emptyState();
  const t = thread(s);
  model.addComment(s, t, { author: 'user', body: 'rename', pending: true });
  assert.equal(model.isVisible(t), false);
  assert.throws(() => model.claudeReply(s, t.id, 'hi'), /not been submitted/);

  const review = model.submitReview(s, { body: 'overall ok' });
  assert.equal(review.commentIds.length, 1);
  assert.equal(model.isVisible(t), true);
  assert.equal(model.takeUndelivered(s).length, 1);
  assert.equal(model.takeUndelivered(s).length, 0);
  assert.throws(() => model.submitReview(s, {}), /Nothing to submit/);
});

test('single comment submits only itself and leaves other drafts pending', () => {
  const s = emptyState();
  const a = thread(s);
  const ca = model.addComment(s, a, { author: 'user', body: 'draft', pending: true });
  const b = thread(s, { line: 5 });
  const cb = model.addComment(s, b, { author: 'user', body: 'now', pending: true });
  const review = model.submitReview(s, { onlyCommentIds: [cb.id] });
  assert.deepEqual(review.commentIds, [cb.id]);
  assert.equal(ca.pending, true);
});

test('claude only suggests resolving; the reviewer resolves, a reviewer reply withdraws the suggestion', () => {
  const s = emptyState();
  const t = thread(s);
  model.addComment(s, t, { author: 'user', body: 'fix', pending: true });
  model.submitReview(s, {});
  model.claudeReply(s, t.id, 'done', { suggestResolve: true });
  assert.equal(t.status, 'open');
  assert.equal(t.resolveSuggested, true);

  model.addComment(s, t, { author: 'user', body: 'not quite', pending: true });
  assert.equal(t.resolveSuggested, true, 'a draft does not withdraw it yet');
  model.submitReview(s, {});
  assert.equal(t.resolveSuggested, undefined);

  model.claudeReply(s, t.id, 'now done', { suggestResolve: true });
  model.setResolved(s, t.id, true, 'user');
  assert.equal(t.status, 'resolved');
  assert.equal(t.resolveSuggested, undefined);

  model.addComment(s, t, { author: 'user', body: 'one more thing', pending: true });
  model.submitReview(s, {});
  assert.equal(t.status, 'open', 'replying reopens a resolved conversation');
});

test('only pending comments can be edited or deleted; deleting the last removes the thread', () => {
  const s = emptyState();
  const t = thread(s);
  const c = model.addComment(s, t, { author: 'user', body: 'x', pending: true });
  model.editComment(s, c.id, 'y');
  assert.equal(c.body, 'y');
  model.deleteComment(s, c.id);
  assert.equal(s.threads.length, 0);

  const t2 = thread(s);
  const c2 = model.addComment(s, t2, { author: 'user', body: 'x', pending: true });
  model.submitReview(s, {});
  assert.throws(() => model.editComment(s, c2.id, 'z'), /Only pending/);
});

test('deleteThreads drops whole conversations and their review references', () => {
  const s = emptyState();
  const a = thread(s);
  const ca = model.addComment(s, a, { author: 'user', body: 'gone', pending: true });
  const b = thread(s, { line: 5 });
  const cb = model.addComment(s, b, { author: 'user', body: 'stays', pending: true });
  const review = model.submitReview(s, {});
  model.claudeReply(s, a.id, 'done');
  assert.throws(() => model.deleteThreads(s, [a.id, 'nope']), /Unknown thread/);
  assert.equal(s.threads.length, 2);
  assert.equal(model.deleteThreads(s, [a.id]), 1);
  assert.deepEqual(s.threads.map((t) => t.id), [b.id]);
  assert.deepEqual(review.commentIds, [cb.id]);
  assert.ok(!review.commentIds.includes(ca.id));
  assert.throws(() => model.deleteThreads(s, []), /ids is required/);
});

test('validation rejects bad anchors and empty bodies', () => {
  const s = emptyState();
  assert.throws(() => model.createThread(s, { path: 'a', side: 'mid', line: 1 }), /side/);
  assert.throws(() => model.createThread(s, { path: 'a', side: 'new', line: 2, startLine: 3 }), /startLine/);
  const t = thread(s);
  assert.throws(() => model.addComment(s, t, { author: 'user', body: '   ' }), /empty/);
});

test('relocate follows a line that moved and gives up when it is gone', () => {
  const t = {
    line: 3, origLine: 3, lineText: 'let c = 3',
    snippet: [{ n: 1, s: 'let a = 1' }, { n: 2, s: 'let b = 2' }, { n: 3, s: 'let c = 3' }],
  };
  assert.equal(relocate(['let a = 1', 'let b = 2', 'let c = 3'], t), 3);
  assert.equal(relocate(['// new', '// lines', 'let a = 1', 'let b = 2', 'let c = 3'], t), 5);
  assert.equal(relocate(['let a = 1', 'let b = 2', 'let c = 42'], t), null);
});

test('relocate refuses trivial lines without matching context', () => {
  const t = { line: 2, origLine: 2, lineText: '}', snippet: [{ n: 1, s: 'foo()' }, { n: 2, s: '}' }] };
  assert.equal(relocate(['bar()', 'x', '}'], t), null);
  assert.equal(relocate(['bar()', 'foo()', '}'], t), 3);
});

test('computeAnchorUpdates on a real working tree', (t) => {
  const repo = tempRepo();
  t.after(repo.cleanup);
  repo.write('a.swift', 'let a = 1\nlet b = 2\nlet c = 3\n');
  const s = emptyState();
  const moved = model.createThread(s, {
    path: 'a.swift', side: 'new', line: 2, lineText: 'let b = 2', snippet: [{ n: 1, s: 'let a = 1' }, { n: 2, s: 'let b = 2' }],
  });
  const lost = model.createThread(s, { path: 'a.swift', side: 'new', line: 3, lineText: 'let c = 3', snippet: [] });
  repo.write('a.swift', '// header\nlet a = 1\nlet b = 2\nlet c = 30\n');
  applyAnchorUpdates(s, computeAnchorUpdates(repo.dir, s));
  assert.equal(moved.line, 3);
  assert.equal(moved.outdated, false);
  assert.equal(lost.outdated, true);
  assert.equal(lost.line, 3);
});

test('findEdited keeps a line that was edited in place and gives up on a deleted one', () => {
  const t = {
    line: 3, origLine: 3, lineText: '    --bg: #1a1b26;',
    snippet: [{ n: 1, s: '@media (dark) {' }, { n: 2, s: '  :root {' }, { n: 3, s: '    --bg: #1a1b26;' }],
    after: ['    --muted: #151b23;', '  }'],
  };
  const edited = ['@media (dark) {', '  :root {', '    --bg: #8b0000;', '    --muted: #151b23;', '  }'];
  assert.equal(relocate(edited, t), null);
  assert.equal(findEdited(edited, t), 3);
  assert.equal(findEdited(['// top', ...edited], t), 4, 'follows the edited line when it also moved');
  const deleted = ['@media (dark) {', '  :root {', '    --muted: #151b23;', '  }'];
  assert.equal(findEdited(deleted, t), null, 'the next line moving up is not an edit');
  assert.equal(findEdited(['@media (light) {', '  :root {', '    --bg: red;', '    --muted: #151b23;', '  }'], t), null);
});

test('an edited line keeps its thread in place as outdated; a revert brings it back, a deletion detaches it', (t) => {
  const repo = tempRepo();
  t.after(repo.cleanup);
  const s = emptyState();
  const thread = model.createThread(s, {
    path: 'a.css', side: 'new', line: 3, lineText: '  --bg: #1a1b26;',
    snippet: [{ n: 1, s: ':root {' }, { n: 2, s: '  --fg: #fff;' }, { n: 3, s: '  --bg: #1a1b26;' }],
    after: ['  --muted: #151b23;', '}'],
  });
  const step = (text) => {
    repo.write('a.css', text);
    applyAnchorUpdates(s, computeAnchorUpdates(repo.dir, s));
    return { line: thread.line, outdated: thread.outdated, detached: thread.detached };
  };
  assert.deepEqual(step(':root {\n  --fg: #fff;\n  --bg: #8b0000;\n  --muted: #151b23;\n}\n'), { line: 3, outdated: true, detached: false });
  assert.deepEqual(step('/* x */\n:root {\n  --fg: #fff;\n  --bg: red;\n  --muted: #151b23;\n}\n'), { line: 4, outdated: true, detached: false });
  assert.deepEqual(step(':root {\n  --fg: #fff;\n  --bg: #1a1b26;\n  --muted: #151b23;\n}\n'), { line: 3, outdated: false, detached: false });
  assert.deepEqual(step(':root {\n  --fg: #fff;\n  --muted: #151b23;\n}\n'), { line: 3, outdated: true, detached: true });
});
