'use strict';

const { execFile, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const MAX_BUFFER = 512 * 1024 * 1024;
const MAX_UNTRACKED_FILES = 300;
const MAX_UNTRACKED_SIZE = 2 * 1024 * 1024;

// Flags that neutralise user config which would change the patch format.
const DIFF_FLAGS = [
  'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-relative',
  '--src-prefix=a/', '--dst-prefix=b/', '--full-index',
];

function run(cwd, args, { okCodes = [0] } = {}) {
  const res = spawnSync('git', ['-c', 'core.quotePath=false', ...args], {
    cwd, encoding: 'utf8', maxBuffer: MAX_BUFFER,
  });
  if (res.error) throw res.error;
  if (!okCodes.includes(res.status)) {
    const err = new Error(`git ${args.join(' ')}: ${(res.stderr || '').trim()}`);
    err.status = res.status;
    throw err;
  }
  return res.stdout;
}

function tryRun(cwd, args) {
  try {
    const out = run(cwd, args).trim();
    return out || null;
  } catch {
    return null;
  }
}

function repoInfo(cwd) {
  const root = tryRun(cwd, ['rev-parse', '--show-toplevel']);
  if (!root) throw new Error(`Not a git repository: ${cwd}`);
  return {
    root,
    gitDir: run(root, ['rev-parse', '--absolute-git-dir']).trim(),
    branch: tryRun(root, ['symbolic-ref', '--short', '-q', 'HEAD']),
    head: tryRun(root, ['rev-parse', '--verify', '-q', 'HEAD']),
  };
}

function refExists(root, ref) {
  return !!tryRun(root, ['rev-parse', '--verify', '-q', `${ref}^{commit}`]);
}

// The branch the current work is most likely based on; HEAD when we are on it already.
function defaultBase(root, branch) {
  const candidates = [];
  const originHead = tryRun(root, ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD']);
  if (originHead) candidates.push(originHead);
  candidates.push('origin/main', 'origin/master', 'main', 'master');
  for (const ref of candidates) {
    const short = ref.replace(/^origin\//, '');
    if (branch && (ref === branch || short === branch)) continue;
    if (refExists(root, ref)) return ref;
  }
  return 'HEAD';
}

// Diff against the merge-base so that changes made on the base branch meanwhile are not shown.
function resolveBase(root, base) {
  const head = tryRun(root, ['rev-parse', '--verify', '-q', 'HEAD']);
  if (!base || base === 'HEAD') {
    return { ref: 'HEAD', sha: head || EMPTY_TREE, viaMergeBase: false };
  }
  const sha = tryRun(root, ['rev-parse', '--verify', '-q', `${base}^{commit}`]);
  if (!sha) throw new Error(`Unknown base ref: ${base}`);
  const mergeBase = head ? tryRun(root, ['merge-base', sha, head]) : null;
  return { ref: base, sha: mergeBase || sha, viaMergeBase: !!mergeBase && mergeBase !== sha };
}

function listRefs(root) {
  const out = tryRun(root, ['for-each-ref', '--sort=-committerdate', '--count=300',
    '--format=%(refname:short)', 'refs/heads', 'refs/remotes']) || '';
  return out.split('\n').filter((r) => r && !r.endsWith('/HEAD'));
}

// Unified patch of the working tree (staged + unstaged + untracked) against baseSha.
function diffText(root, baseSha, context = 3) {
  const unified = `-U${context}`;
  let patch = run(root, [...DIFF_FLAGS, '-M', unified, baseSha, '--']);
  const skipped = [];
  const untracked = run(root, ['ls-files', '--others', '--exclude-standard', '-z'])
    .split('\0').filter(Boolean);
  for (const [i, file] of untracked.entries()) {
    if (i >= MAX_UNTRACKED_FILES) {
      skipped.push({ path: file, reason: 'too many untracked files' });
      continue;
    }
    let stat;
    try {
      stat = fs.lstatSync(path.join(root, file));
    } catch {
      continue;
    }
    if (!stat.isFile() && !stat.isSymbolicLink()) continue;
    if (stat.size > MAX_UNTRACKED_SIZE) {
      skipped.push({ path: file, reason: 'file is too large' });
      continue;
    }
    patch += run(root, [...DIFF_FLAGS, '--no-index', unified, '--', '/dev/null', file], { okCodes: [0, 1] });
  }
  return { patch, skipped };
}

function unquote(s) {
  if (!s.startsWith('"')) return s;
  const bytes = [];
  for (let i = 1; i < s.length - 1; i++) {
    const ch = s[i];
    if (ch !== '\\') {
      bytes.push(...Buffer.from(ch, 'utf8'));
      continue;
    }
    const next = s[++i];
    const simple = { n: 10, t: 9, r: 13, '"': 34, '\\': 92, a: 7, b: 8, f: 12, v: 11 };
    if (next in simple) {
      bytes.push(simple[next]);
    } else if (/[0-7]/.test(next)) {
      bytes.push(parseInt(s.slice(i, i + 3), 8));
      i += 2;
    } else {
      bytes.push(...Buffer.from(next, 'utf8'));
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function parsePathLine(raw) {
  const value = unquote(raw.replace(/\t$/, ''));
  if (value === '/dev/null') return null;
  return value.replace(/^[ab]\//, '');
}

// "diff --git a/P b/P" — only reliable when both sides are equal, which is the case for binaries/mode changes.
function pathFromHeader(header) {
  const rest = header.slice('diff --git '.length);
  if (rest.startsWith('"')) {
    const m = /^("(?:[^"\\]|\\.)*") ("(?:[^"\\]|\\.)*"|.*)$/.exec(rest);
    if (m) return parsePathLine(m[2]);
  }
  const len = (rest.length - 5) / 2;
  if (Number.isInteger(len) && rest.slice(len + 2, len + 5) === ' b/') return rest.slice(len + 5);
  const idx = rest.lastIndexOf(' b/');
  return idx >= 0 ? rest.slice(idx + 3) : rest;
}

function finalizeFile(file) {
  const newPath = file.renameTo || file.newPath;
  const oldPath = file.renameFrom || file.oldPath;
  file.path = newPath || oldPath || pathFromHeader(file.header);
  file.oldPath = oldPath || file.path;
  let additions = 0;
  let deletions = 0;
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if (line.t === '+') additions++;
      else if (line.t === '-') deletions++;
    }
  }
  file.additions = additions;
  file.deletions = deletions;
  file.id = crypto.createHash('sha1').update(file.raw.join('\n')).digest('hex').slice(0, 16);
  // Identity of the change itself (content before/after), independent of context size and hunk layout.
  // A pure rename or mode change has no blob line, so its paths and modes identify it.
  file.contentKey = file.oldBlob && file.newBlob
    ? `${file.oldBlob}..${file.newBlob}`
    : `meta:${file.oldPath}->${file.path}:${file.oldMode || ''}->${file.newMode || ''}`;
  delete file.oldBlob;
  delete file.newBlob;
  delete file.raw;
  delete file.header;
  delete file.newPath;
  delete file.renameFrom;
  delete file.renameTo;
  return file;
}

function parsePatch(text) {
  const files = [];
  let file = null;
  let hunk = null;
  let oldNo = 0;
  let newNo = 0;
  let oldLeft = 0;
  let newLeft = 0;

  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git ')) {
      if (file) files.push(finalizeFile(file));
      file = { header: line, raw: [line], status: 'modified', binary: false, hunks: [], oldPath: null, newPath: null };
      hunk = null;
      continue;
    }
    if (!file) continue;
    file.raw.push(line);

    if (hunk) {
      if (line.startsWith('\\')) {
        const last = hunk.lines[hunk.lines.length - 1];
        if (last) last.noNewline = true;
        continue;
      }
      if (oldLeft > 0 || newLeft > 0) {
        const t = line[0];
        const s = line.slice(1);
        if (t === ' ' || (line === '' && oldLeft > 0 && newLeft > 0)) {
          hunk.lines.push({ t: ' ', o: oldNo++, n: newNo++, s });
          oldLeft--;
          newLeft--;
          continue;
        }
        if (t === '-') {
          hunk.lines.push({ t: '-', o: oldNo++, n: null, s });
          oldLeft--;
          continue;
        }
        if (t === '+') {
          hunk.lines.push({ t: '+', o: null, n: newNo++, s });
          newLeft--;
          continue;
        }
      }
      hunk = null;
    }

    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/.exec(line);
    if (m) {
      hunk = {
        oldStart: +m[1], oldLines: m[2] === undefined ? 1 : +m[2],
        newStart: +m[3], newLines: m[4] === undefined ? 1 : +m[4],
        section: m[5] || '', lines: [],
      };
      oldNo = hunk.oldStart;
      newNo = hunk.newStart;
      oldLeft = hunk.oldLines;
      newLeft = hunk.newLines;
      file.hunks.push(hunk);
    } else if (line.startsWith('--- ')) {
      file.oldPath = parsePathLine(line.slice(4));
    } else if (line.startsWith('+++ ')) {
      file.newPath = parsePathLine(line.slice(4));
    } else if (line.startsWith('new file mode')) {
      file.status = 'added';
    } else if (line.startsWith('deleted file mode')) {
      file.status = 'deleted';
    } else if (line.startsWith('rename from ')) {
      file.status = 'renamed';
      file.renameFrom = unquote(line.slice('rename from '.length));
    } else if (line.startsWith('rename to ')) {
      file.renameTo = unquote(line.slice('rename to '.length));
    } else if (line.startsWith('Binary files ') || line === 'GIT binary patch') {
      file.binary = true;
    } else if (line.startsWith('index ')) {
      const blobs = /^index ([0-9a-f]+)\.\.([0-9a-f]+)/.exec(line);
      if (blobs) [, file.oldBlob, file.newBlob] = blobs;
    } else if (line.startsWith('old mode ')) {
      file.oldMode = line.slice('old mode '.length);
    } else if (line.startsWith('new mode ')) {
      file.newMode = line.slice('new mode '.length);
    }
  }
  if (file) files.push(finalizeFile(file));
  return files;
}

function insideRoot(root, rel) {
  const abs = path.resolve(root, rel);
  return abs === root || abs.startsWith(root + path.sep) ? abs : null;
}

// Content of a file: 'new' = working tree, 'old' = at baseSha. null when it does not exist.
function readFileAt(root, side, baseSha, rel) {
  if (side === 'new') {
    const abs = insideRoot(root, rel);
    if (!abs) return null;
    try {
      return fs.readFileSync(abs, 'utf8');
    } catch {
      return null;
    }
  }
  if (!baseSha || baseSha === EMPTY_TREE) return null;
  try {
    return run(root, ['show', `${baseSha}:${rel}`]);
  } catch {
    return null;
  }
}

function splitLines(content) {
  if (content === null || content === undefined) return null;
  const lines = content.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

// ---------- async variants for the server: git runs in child processes without blocking the event loop ----------
// (the server also relays the live terminal session, so a synchronous diff would freeze typing).

function runAsync(cwd, args, { okCodes = [0] } = {}) {
  return new Promise((resolve, reject) => {
    execFile('git', ['-c', 'core.quotePath=false', ...args], { cwd, encoding: 'utf8', maxBuffer: MAX_BUFFER }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : null) : 0;
      if (err && !okCodes.includes(code)) {
        const error = new Error(`git ${args.join(' ')}: ${(stderr || err.message || '').trim()}`);
        error.status = code;
        reject(error);
        return;
      }
      resolve(stdout);
    });
  });
}

const tryRunAsync = (cwd, args) => runAsync(cwd, args).then((out) => out.trim() || null, () => null);

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

async function repoInfoAsync(cwd) {
  const root = await tryRunAsync(cwd, ['rev-parse', '--show-toplevel']);
  if (!root) throw new Error(`Not a git repository: ${cwd}`);
  const [gitDir, branch, head] = await Promise.all([
    runAsync(root, ['rev-parse', '--absolute-git-dir']).then((o) => o.trim()),
    tryRunAsync(root, ['symbolic-ref', '--short', '-q', 'HEAD']),
    tryRunAsync(root, ['rev-parse', '--verify', '-q', 'HEAD']),
  ]);
  return { root, gitDir, branch, head };
}

async function defaultBaseAsync(root, branch) {
  const originHead = await tryRunAsync(root, ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD']);
  const candidates = [...(originHead ? [originHead] : []), 'origin/main', 'origin/master', 'main', 'master']
    .filter((ref) => !(branch && (ref === branch || ref.replace(/^origin\//, '') === branch)));
  const exists = await Promise.all(candidates.map((ref) => tryRunAsync(root, ['rev-parse', '--verify', '-q', `${ref}^{commit}`])));
  const index = exists.findIndex(Boolean);
  return index >= 0 ? candidates[index] : 'HEAD';
}

async function resolveBaseAsync(root, base) {
  const head = await tryRunAsync(root, ['rev-parse', '--verify', '-q', 'HEAD']);
  if (!base || base === 'HEAD') return { ref: 'HEAD', sha: head || EMPTY_TREE, viaMergeBase: false };
  const sha = await tryRunAsync(root, ['rev-parse', '--verify', '-q', `${base}^{commit}`]);
  if (!sha) throw new Error(`Unknown base ref: ${base}`);
  const mergeBase = head ? await tryRunAsync(root, ['merge-base', sha, head]) : null;
  return { ref: base, sha: mergeBase || sha, viaMergeBase: !!mergeBase && mergeBase !== sha };
}

async function diffTextAsync(root, baseSha, context = 3) {
  const unified = `-U${context}`;
  const [tracked, untrackedList] = await Promise.all([
    runAsync(root, [...DIFF_FLAGS, '-M', unified, baseSha, '--']),
    runAsync(root, ['ls-files', '--others', '--exclude-standard', '-z']),
  ]);
  const skipped = [];
  const candidates = [];
  for (const [i, file] of untrackedList.split('\0').filter(Boolean).entries()) {
    if (i >= MAX_UNTRACKED_FILES) {
      skipped.push({ path: file, reason: 'too many untracked files' });
      continue;
    }
    candidates.push(file);
  }
  const patches = await mapLimit(candidates, 8, async (file) => {
    let stat;
    try {
      stat = await fs.promises.lstat(path.join(root, file));
    } catch {
      return '';
    }
    if (!stat.isFile() && !stat.isSymbolicLink()) return '';
    if (stat.size > MAX_UNTRACKED_SIZE) {
      skipped.push({ path: file, reason: 'file is too large' });
      return '';
    }
    return runAsync(root, [...DIFF_FLAGS, '--no-index', unified, '--', '/dev/null', file], { okCodes: [0, 1] });
  });
  return { patch: tracked + patches.join(''), skipped };
}

// Every file of the working directory git knows about or would pick up: tracked plus untracked, minus ignored.
async function listFilesAsync(root) {
  const out = await runAsync(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--deduplicate']);
  return [...new Set(out.split('\0').filter(Boolean))].sort();
}

module.exports = {
  insideRoot,
  listFilesAsync,
  repoInfoAsync,
  defaultBaseAsync,
  resolveBaseAsync,
  diffTextAsync,
  EMPTY_TREE,
  run,
  repoInfo,
  defaultBase,
  resolveBase,
  listRefs,
  diffText,
  parsePatch,
  readFileAt,
  splitLines,
  unquote,
};
