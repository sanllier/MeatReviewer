'use strict';

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const REPO = path.join(__dirname, '..');

function run(cmd, args, env) {
  const res = spawnSync(cmd, args, { encoding: 'utf8', env: { ...process.env, ...env } });
  return { status: res.status, out: `${res.stdout}${res.stderr}` };
}

test('install.sh copies a self-contained install, switches modes and uninstalls', (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'meatreview-install-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  // A throwaway clone: the install must keep working after it is deleted.
  const clone = path.join(tmp, 'clone');
  fs.mkdirSync(clone);
  for (const item of ['install.sh', 'package.json', 'bin', 'lib', 'public', 'skill']) {
    fs.cpSync(path.join(REPO, item), path.join(clone, item), { recursive: true });
  }
  const env = { SKILL_DIR: path.join(tmp, 'skills', 'meatreview'), BIN_DIR: path.join(tmp, 'bin') };
  const link = path.join(env.BIN_DIR, 'meatreview');
  const installed = path.join(env.SKILL_DIR, 'bin', 'meatreview.js');

  assert.equal(run('sh', [path.join(clone, 'install.sh')], env).status, 0);
  assert.ok(fs.existsSync(path.join(env.SKILL_DIR, 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(env.SKILL_DIR, '.meatreview-install')));
  assert.equal(fs.readlinkSync(link), installed);

  fs.rmSync(clone, { recursive: true, force: true });
  const help = run(link, ['--help'], env);
  assert.equal(help.status, 0, help.out);
  assert.match(help.out, /meatreview — local GitHub-style review/);

  // Skill-only from a fresh clone: the command goes away, the skill stays usable through node.
  fs.mkdirSync(clone);
  for (const item of ['install.sh', 'package.json', 'bin', 'lib', 'public', 'skill']) {
    fs.cpSync(path.join(REPO, item), path.join(clone, item), { recursive: true });
  }
  assert.equal(run('sh', [path.join(clone, 'install.sh'), '--skill-only'], env).status, 0);
  assert.ok(!fs.existsSync(link));
  assert.equal(run(process.execPath, [installed, '--help'], env).status, 0);

  // A directory the installer did not make is never replaced or removed.
  fs.writeFileSync(path.join(env.SKILL_DIR, '.meatreview-install'), 'x');
  assert.equal(run('sh', [path.join(clone, 'install.sh'), '--uninstall'], env).status, 0);
  assert.ok(!fs.existsSync(env.SKILL_DIR));
  fs.mkdirSync(env.SKILL_DIR, { recursive: true });
  const refused = run('sh', [path.join(clone, 'install.sh')], env);
  assert.notEqual(refused.status, 0);
  assert.match(refused.out, /was not made by this installer/);
  assert.equal(run('sh', [path.join(clone, 'install.sh'), '--uninstall'], env).status, 0);
  assert.ok(fs.existsSync(env.SKILL_DIR), 'a foreign directory survives --uninstall');
});

test('install.sh piped into sh downloads the sources itself (curl ... | sh)', (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'meatreview-pipe-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  // A local git repository stands in for GitHub.
  const origin = path.join(tmp, 'origin');
  fs.mkdirSync(origin);
  for (const item of ['install.sh', 'package.json', 'bin', 'lib', 'public', 'skill']) {
    fs.cpSync(path.join(REPO, item), path.join(origin, item), { recursive: true });
  }
  const git = (...args) => spawnSync('git', ['-C', origin, ...args], { encoding: 'utf8' });
  git('init', '-q', '-b', 'master');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'v1');
  const env = {
    SKILL_DIR: path.join(tmp, 'skills', 'meatreview'), BIN_DIR: path.join(tmp, 'bin'),
    MEATREVIEW_REPO: origin, TMPDIR: tmp,
  };
  const script = fs.readFileSync(path.join(REPO, 'install.sh'));
  const pipe = (args) => spawnSync('sh', ['-s', '--', ...args], { input: script, encoding: 'utf8', cwd: tmp, env: { ...process.env, ...env } });

  const full = pipe([]);
  assert.equal(full.status, 0, full.stderr);
  assert.match(full.stdout, /downloading/);
  assert.equal(spawnSync(path.join(env.BIN_DIR, 'meatreview'), ['--help']).status, 0);
  const left = fs.readdirSync(tmp).filter((name) => name.startsWith('meatreview-src.'));
  assert.deepEqual(left, [], 'the downloaded sources are cleaned up');

  assert.equal(pipe(['--skill-only']).status, 0);
  assert.ok(!fs.existsSync(path.join(env.BIN_DIR, 'meatreview')));
  assert.ok(fs.existsSync(path.join(env.SKILL_DIR, 'SKILL.md')));
});

test('meatreview update reinstalls the latest version in the same mode', async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'meatreview-update-')));
  const origin = path.join(tmp, 'origin');
  fs.mkdirSync(origin);
  for (const item of ['install.sh', 'package.json', 'bin', 'lib', 'public', 'skill']) {
    fs.cpSync(path.join(REPO, item), path.join(origin, item), { recursive: true });
  }
  const git = (...args) => spawnSync('git', ['-C', origin, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
  git('init', '-q', '-b', 'master');
  git('add', '.');
  git('commit', '-qm', 'v1');
  // Serves install.sh the way raw.githubusercontent.com does.
  const server = http.createServer((req, res) => res.end(fs.readFileSync(path.join(origin, 'install.sh'))));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const env = {
    ...process.env, SKILL_DIR: path.join(tmp, 'skills', 'meatreview'), BIN_DIR: path.join(tmp, 'bin'),
    MEATREVIEW_REPO: origin, MEATREVIEW_INSTALLER_URL: `http://127.0.0.1:${server.address().port}/install.sh`,
  };
  const installed = path.join(env.SKILL_DIR, 'bin', 'meatreview.js');
  const node = (args) => new Promise((resolve) => {
    const child = spawn(process.execPath, args, { env, cwd: tmp });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('exit', (status) => resolve({ status, out }));
  });

  assert.equal(spawnSync('sh', [path.join(origin, 'install.sh'), '--skill-only'], { env }).status, 0);
  const before = (await node([installed, 'version'])).out;
  assert.match(before, /skill only/);

  fs.appendFileSync(path.join(origin, 'skill', 'SKILL.md'), '\n<!-- v2 -->\n');
  git('commit', '-qam', 'v2');
  const update = await node([installed, 'update']);
  assert.equal(update.status, 0, update.out);
  assert.match(fs.readFileSync(path.join(env.SKILL_DIR, 'SKILL.md'), 'utf8'), /v2/);
  const after = (await node([installed, 'version'])).out;
  assert.notEqual(after, before);
  assert.match(after, /skill only/, 'the mode is kept');
  assert.ok(!fs.existsSync(path.join(env.BIN_DIR, 'meatreview')), 'skill-only stays out of bin');
});
