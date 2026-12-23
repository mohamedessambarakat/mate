import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

const workflow = readFileSync(new URL('./workflows/ci.yml', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const job = (name) => new RegExp(`^  ${name}:\\n((?:(?:    .*)?\\n)+)`, 'm').exec(workflow)?.[1] ?? assert.fail(`no job ${name}`);
/** The shell script of a job's only multi-line step, as GitHub runs it. */
const script = (name) => /^ {8}run: \|\n((?:(?: {10}.*)?\n)+)/m.exec(job(name))?.[1].replaceAll(/^ {10}/gm, '') ?? assert.fail(`no script in ${name}`);
const bash = (text, options) => spawnSync('bash', ['-e', '-o', 'pipefail', '-c', text], { encoding: 'utf8', ...options });

/** What the changes job hands to the other jobs when the base revision holds `classifier` (none: the file is missing). */
function pick(classifier) {
  const cwd = mkdtempSync(join(tmpdir(), 'mate-ci-pick-'));
  try {
    const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { cwd, encoding: 'utf8' }).trim();
    git('init', '-q');
    mkdirSync(join(cwd, '.github'));
    if (classifier !== undefined) writeFileSync(join(cwd, '.github/classify-ci.mjs'), classifier);
    git('add', '-A');
    git('commit', '-q', '--allow-empty', '-m', 'base');
    const base = git('rev-parse', 'HEAD');
    const result = bash(script('changes'), { cwd, env: { ...process.env, BASE: base, HEAD: base, RUNNER_TEMP: cwd, GITHUB_OUTPUT: join(cwd, 'output') } });
    assert.equal(result.status, 0, result.stderr);
    return Object.fromEntries(readFileSync(join(cwd, 'output'), 'utf8').trim().split('\n').map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function assertWhole(shards, what) {
  assert.ok(shards.length > 0, what);
  assert.deepEqual(shards, shards.map((_, i) => `${i + 1}/${shards.length}`), `${what} runs every shard once`);
}
const linuxShards = (picked, node) => JSON.parse(picked.matrix).include.filter((entry) => entry.os === 'ubuntu-latest' && entry.node === node).map((entry) => entry.shard);

it('runs every shard of Node 24, Node 24.3.0 and Windows for a source change or an unusable classifier result', () => {
  for (const classifier of ["console.log('full')", "console.log('nomac')", "console.log('')", 'process.exit(1)', undefined]) {
    const picked = pick(classifier);
    assert.deepEqual([picked.lane, picked.run, picked.windows], ['full', 'true', 'true'], String(classifier));
    assertWhole(linuxShards(picked, '24'), 'Node 24');
    assertWhole(linuxShards(picked, '24.3.0'), 'Node 24.3.0');
  }
  const windows = /shard: \[(.+)\]/.exec(job('windows-shard'))?.[1] ?? assert.fail('no Windows shards');
  assertWhole(windows.split(', ').map((shard) => shard.replaceAll("'", '')), 'Windows');
});

it('runs the whole suite on Node 24 alone for a text change, and nothing for a docs change', () => {
  const linux = pick("console.log('linux')");
  assert.deepEqual([linux.run, linux.windows], ['true', 'false']);
  assertWhole(linuxShards(linux, '24'), 'Node 24');
  assert.deepEqual(linuxShards(linux, '24.3.0'), []);
  const skip = pick("console.log('skip')");
  assert.deepEqual([skip.run, skip.windows], ['false', 'false']);
});

it('starts macOS for a source change on main and never for a pull request', () => {
  assert.match(workflow, /^on:\n {2}push:\n {4}branches: \[main\]\n {2}pull_request:\n\n/m);
  assert.match(job('macos'), /^ {4}if: github\.event_name == 'push' && needs\.changes\.outputs\.lane == 'full'$/m);
  assert.deepEqual(workflow.match(/runs-on: macos\S*/g), ['runs-on: macos-latest'], 'no other job uses macOS');
});

it('passes the required check only when every Linux and Windows job that should run passed', () => {
  assert.match(job('required'), /needs: \[changes, test, windows-shard\]\n {4}if: always\(\)/);
  const required = (env) => bash(script('required'), { env: { ...process.env, CHANGES: 'success', RUN: 'true', TEST: 'success', WINDOWS: 'true', SHARDS: 'success', ...env } }).status === 0;
  assert.equal(required({}), true);
  assert.equal(required({ WINDOWS: 'false', SHARDS: 'skipped' }), true);
  assert.equal(required({ RUN: 'false', TEST: 'skipped', WINDOWS: 'false', SHARDS: 'skipped' }), true);
  for (const name of ['CHANGES', 'TEST', 'SHARDS']) {
    for (const result of ['failure', 'cancelled', 'skipped', '']) assert.equal(required({ [name]: result }), false, `${name}=${result}`);
  }
});
