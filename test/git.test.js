'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const git = require('../lib/git');
const { tempRepo } = require('./helpers');

test('parsePatch: modified file with line numbers and no-newline marker', () => {
  const patch = [
    'diff --git a/src/a.swift b/src/a.swift',
    'index 111..222 100644',
    '--- a/src/a.swift',
    '+++ b/src/a.swift',
    '@@ -1,3 +1,4 @@ struct A {',
    ' let a = 1',
    '-let b = 2',
    '+let b = 3',
    '+let c = 4',
    ' ',
    '\\ No newline at end of file',
    '',
  ].join('\n');
  const [file] = git.parsePatch(patch);
  assert.equal(file.path, 'src/a.swift');
  assert.equal(file.status, 'modified');
  assert.equal(file.additions, 2);
  assert.equal(file.deletions, 1);
  const [hunk] = file.hunks;
  assert.equal(hunk.section, 'struct A {');
  assert.deepEqual(hunk.lines.map((l) => [l.t, l.o, l.n]), [
    [' ', 1, 1], ['-', 2, null], ['+', null, 2], ['+', null, 3], [' ', 3, 4],
  ]);
  assert.equal(hunk.lines[4].noNewline, true);
  assert.equal(hunk.lines[4].s, '');
});

test('parsePatch: deleted line that looks like a file header stays inside the hunk', () => {
  const patch = [
    'diff --git a/x.md b/x.md',
    '--- a/x.md',
    '+++ b/x.md',
    '@@ -1,2 +1,1 @@',
    '--- a/not-a-header',
    ' keep',
    '',
  ].join('\n');
  const [file] = git.parsePatch(patch);
  assert.equal(file.hunks[0].lines[0].t, '-');
  assert.equal(file.hunks[0].lines[0].s, '-- a/not-a-header');
});

test('unquote handles C-style escapes and octal UTF-8', () => {
  assert.equal(git.unquote('"a\\"b\\\\c\\td"'), 'a"b\\c\td');
  assert.equal(git.unquote('"\\320\\277"'), 'п');
  assert.equal(git.unquote('plain'), 'plain');
});

test('diffText on a real repo: modified, added, deleted, renamed, untracked, binary, spaces', (t) => {
  const repo = tempRepo();
  t.after(repo.cleanup);
  repo.write('keep.txt', 'one\ntwo\nthree\n');
  repo.write('gone.txt', 'bye\n');
  repo.write('old name.txt', 'a\nb\nc\nd\ne\nf\n');
  repo.write('img.bin', Buffer.from([0, 1, 2, 3]));
  repo.git('add', '.');
  repo.git('commit', '-qm', 'init');

  repo.write('keep.txt', 'one\nTWO\nthree\n');
  repo.git('rm', '-q', 'gone.txt');
  repo.git('mv', 'old name.txt', 'new name.txt');
  repo.write('img.bin', Buffer.from([0, 1, 2, 4]));
  repo.write('fresh dir/новый.swift', 'let x = 1\n');

  const base = git.resolveBase(repo.dir, 'HEAD');
  const { patch } = git.diffText(repo.dir, base.sha, 3);
  const files = Object.fromEntries(git.parsePatch(patch).map((f) => [f.path, f]));

  assert.equal(files['keep.txt'].status, 'modified');
  assert.equal(files['gone.txt'].status, 'deleted');
  assert.equal(files['new name.txt'].status, 'renamed');
  assert.equal(files['new name.txt'].oldPath, 'old name.txt');
  assert.equal(files['img.bin'].binary, true);
  assert.equal(files['fresh dir/новый.swift'].status, 'added');
  assert.equal(files['fresh dir/новый.swift'].hunks[0].lines[0].n, 1);
});

test('defaultBase and resolveBase use the merge-base of the default branch', (t) => {
  const repo = tempRepo();
  t.after(repo.cleanup);
  repo.write('a.txt', '1\n');
  repo.git('add', '.');
  repo.git('commit', '-qm', 'init');
  const forkPoint = repo.git('rev-parse', 'HEAD').trim();
  repo.git('checkout', '-qb', 'feature');
  repo.write('a.txt', '2\n');
  repo.git('commit', '-qam', 'feature work');
  repo.git('checkout', '-q', 'master');
  repo.write('b.txt', 'master moved on\n');
  repo.git('add', '.');
  repo.git('commit', '-qm', 'master work');
  repo.git('checkout', '-q', 'feature');

  assert.equal(git.defaultBase(repo.dir, 'feature'), 'master');
  assert.equal(git.defaultBase(repo.dir, 'master'), 'HEAD');
  const base = git.resolveBase(repo.dir, 'master');
  assert.equal(base.sha, forkPoint);
  assert.equal(base.viaMergeBase, true);
  const paths = git.parsePatch(git.diffText(repo.dir, base.sha, 3).patch).map((f) => f.path);
  assert.deepEqual(paths, ['a.txt']);
});

test('empty repository diffs against the empty tree', (t) => {
  const repo = tempRepo();
  t.after(repo.cleanup);
  repo.write('first.txt', 'hello\n');
  const base = git.resolveBase(repo.dir, 'HEAD');
  assert.equal(base.sha, git.EMPTY_TREE);
  const files = git.parsePatch(git.diffText(repo.dir, base.sha, 3).patch);
  assert.deepEqual(files.map((f) => [f.path, f.status]), [['first.txt', 'added']]);
});

test('contentKey identifies the change by content: stable across context sizes, new on edits, per base', (t) => {
  const repo = tempRepo();
  t.after(repo.cleanup);
  const body = (n) => Array.from({ length: 40 }, (_, i) => `line ${i + 1}${i === n ? ' changed' : ''}`).join('\n') + '\n';
  repo.write('a.txt', body(-1));
  repo.write('old.txt', 'same\n');
  repo.write('run.sh', 'echo\n');
  repo.git('add', '.');
  repo.git('commit', '-qm', 'base');
  const forkPoint = repo.git('rev-parse', 'HEAD').trim();
  repo.write('a.txt', body(5));
  repo.git('commit', '-qam', 'branch work');
  repo.write('a.txt', body(30));
  repo.git('mv', 'old.txt', 'new.txt');
  fs.chmodSync(path.join(repo.dir, 'run.sh'), 0o755);

  const keys = (base, context) => Object.fromEntries(
    git.parsePatch(git.diffText(repo.dir, base, context).patch).map((f) => [f.path, f.contentKey]));
  const head = git.resolveBase(repo.dir, 'HEAD').sha;
  const u3 = keys(head, 3);
  const u10 = keys(head, 10);
  assert.deepEqual(u3, u10, 'context size must not change the key');
  assert.match(u3['a.txt'], /^[0-9a-f]{40}\.\.[0-9a-f]{40}$/);
  assert.equal(u3['new.txt'], 'meta:old.txt->new.txt:->');
  assert.equal(u3['run.sh'], 'meta:run.sh->run.sh:100644->100755');

  const whole = keys(forkPoint, 3);
  assert.notEqual(whole['a.txt'], u3['a.txt'], 'Uncommitted and Whole are different changes');
  assert.equal(whole['a.txt'].split('..')[1], u3['a.txt'].split('..')[1], 'same content after the change');

  repo.write('a.txt', body(31));
  assert.notEqual(keys(head, 3)['a.txt'], u3['a.txt'], 'editing the file changes the key');
});

test('async diff (used by the server) produces exactly the same patch as the sync one', async (t) => {
  const repo = tempRepo();
  t.after(repo.cleanup);
  repo.write('a.txt', 'one\ntwo\n');
  repo.write('gone.txt', 'bye\n');
  repo.git('add', '.');
  repo.git('commit', '-qm', 'init');
  repo.write('a.txt', 'one\nTWO\n');
  repo.git('rm', '-q', 'gone.txt');
  for (let i = 0; i < 12; i++) repo.write(`new/file${i}.txt`, `content ${i}\n`);
  const head = git.resolveBase(repo.dir, 'HEAD').sha;
  const [info, base, async] = await Promise.all([
    git.repoInfoAsync(repo.dir), git.resolveBaseAsync(repo.dir, 'HEAD'), git.diffTextAsync(repo.dir, head, 5),
  ]);
  assert.deepEqual(info, git.repoInfo(repo.dir));
  assert.deepEqual(base, git.resolveBase(repo.dir, 'HEAD'));
  assert.equal(await git.defaultBaseAsync(repo.dir, 'master'), git.defaultBase(repo.dir, 'master'));
  assert.equal(async.patch, git.diffText(repo.dir, head, 5).patch);
});
