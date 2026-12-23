import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

/** The parsed workflow. Ruby is on GitHub's Ubuntu runners and brings a YAML parser; YAML 1.1 reads the key `on` as true. */
const { true: triggers, concurrency, jobs } = JSON.parse(
  execFileSync('ruby', ['-ryaml', '-rjson', '-e', 'puts JSON.generate(YAML.safe_load(STDIN.read))'], { input: readFileSync(new URL('./workflows/ci.yml', import.meta.url)), encoding: 'utf8' }),
);
const script = (name) => jobs[name].steps.find((step) => step.run)?.run ?? assert.fail(`no script in ${name}`);
/** The value of a GitHub expression. The ones used here mean the same in JavaScript. */
const expression = (text, contexts) => {
  const scope = { always: () => true, fromJSON: JSON.parse, ...contexts };
  return new Function(...Object.keys(scope), `return (${text});`)(...Object.values(scope));
};
/** The value of a workflow field, which may hold `${{ }}` expressions. */
const value = (field, contexts) => {
  if (typeof field !== 'string') return field;
  const whole = /^\$\{\{((?:(?!\}\}).)*)\}\}$/.exec(field);
  return whole ? expression(whole[1], contexts) : field.replaceAll(/\$\{\{(.*?)\}\}/g, (_, text) => expression(text, contexts));
};
const starts = (job, contexts) => job.if === undefined || Boolean(/^\$\{\{/.test(job.if) ? value(job.if, contexts) : expression(job.if, contexts));
/** The runner labels a job asks for, over all its matrix entries. */
const runners = (job, contexts) => {
  const matrix = Object.entries(value(job.strategy?.matrix, contexts) ?? {});
  const entries = matrix.flatMap(([key, list]) => (key === 'include' ? list : value(list, contexts).map((item) => ({ [key]: item }))));
  return (entries.length > 0 ? entries : [{}]).flatMap((entry) => value(job['runs-on'], { ...contexts, matrix: entry }));
};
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
    assertWhole(value(jobs['windows-shard'].strategy.matrix, { needs: { changes: { outputs: picked } } }).shard, 'Windows');
  }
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
  assert.deepEqual(Object.keys(triggers).sort(), ['pull_request', 'push']);
  assert.deepEqual(triggers.push, { branches: ['main'] });
  const macosJobs = (event, lane) => {
    const steps = { pick: { outputs: pick(`console.log('${lane}')`) } };
    const outputs = Object.fromEntries(Object.entries(jobs.changes.outputs).map(([name, field]) => [name, value(field, { steps })]));
    const contexts = { github: event, needs: { changes: { result: 'success', outputs } } };
    return Object.keys(jobs).filter((name) => starts(jobs[name], contexts) && runners(jobs[name], contexts).some((label) => /macos/i.test(label)));
  };
  for (const lane of ['full', 'linux', 'skip']) {
    assert.deepEqual(macosJobs({ event_name: 'pull_request', ref: 'refs/pull/1/merge' }, lane), [], `pull request, ${lane}`);
    assert.deepEqual(macosJobs({ event_name: 'push', ref: 'refs/heads/main' }, lane), lane === 'full' ? ['macos'] : [], `main, ${lane}`);
  }
});

it('keeps the run of every push to main, and only the newest run of a pull request', () => {
  const run = (event_name, ref, sha) => {
    const contexts = { github: { workflow: 'CI', event_name, ref, sha } };
    return { group: value(concurrency.group, contexts), cancels: value(concurrency['cancel-in-progress'], contexts), macos: value(jobs.macos.concurrency.group, contexts) };
  };
  const [first, second] = ['a', 'b'].map((sha) => run('push', 'refs/heads/main', sha));
  assert.notEqual(first.group, second.group);
  assert.equal(first.cancels, false);
  const [older, newer, other] = [['1', 'c'], ['1', 'd'], ['2', 'e']].map(([pr, sha]) => run('pull_request', `refs/pull/${pr}/merge`, sha));
  assert.equal(older.group, newer.group);
  assert.notEqual(older.group, other.group);
  assert.equal(older.cancels, true);
  assert.equal(first.macos, second.macos, 'macOS runs one at a time');
  assert.equal(jobs.macos.concurrency.queue, 'max', 'a waiting macOS job is not replaced');
  assert.ok(!jobs.macos.concurrency['cancel-in-progress']);
});

it('passes the required check only when every Linux and Windows job that should run passed', () => {
  assert.deepEqual([...jobs.required.needs].sort(), ['changes', 'test', 'windows-shard']);
  assert.equal(jobs.required.if, 'always()');
  const { matrix: every, windows_matrix } = pick("console.log('full')");
  const { matrix: newest } = pick("console.log('linux')");
  const full = { CHANGES: 'success', LANE: 'full', TEST: 'success', LINUX_MATRIX: every, WINDOWS: 'success', WINDOWS_MATRIX: windows_matrix };
  const linux = { ...full, LANE: 'linux', LINUX_MATRIX: newest, WINDOWS: 'skipped' };
  const skip = { ...linux, LANE: 'skip', TEST: 'skipped' };
  assert.deepEqual(Object.keys(jobs.required.steps[0].env).sort(), Object.keys(full).sort());
  const required = (env) => bash(script('required'), { env: { ...process.env, ...env } }).status === 0;
  for (const env of [full, linux, skip]) {
    assert.equal(required(env), true, env.LANE);
    for (const name of ['CHANGES', 'TEST', 'WINDOWS']) {
      for (const result of ['failure', 'cancelled', 'skipped', 'success', '']) assert.equal(required({ ...env, [name]: result }), result === env[name], `${env.LANE}: ${name}=${result}`);
    }
  }
  for (const LANE of ['', 'nomac']) for (const env of [full, skip]) assert.equal(required({ ...env, LANE }), false, `lane ${LANE}`);
  // A shard that never ran leaves the job's result at success, so each one is taken out in turn.
  const without = (list, i) => list.filter((_, at) => at !== i);
  const { include } = JSON.parse(every);
  include.forEach((entry, i) => assert.equal(required({ ...full, LINUX_MATRIX: JSON.stringify({ include: without(include, i) }) }), false, `no Node ${entry.node} ${entry.shard}`));
  const { shard } = JSON.parse(windows_matrix);
  shard.forEach((name, i) => assert.equal(required({ ...full, WINDOWS_MATRIX: JSON.stringify({ shard: without(shard, i) }) }), false, `no Windows ${name}`));
  assert.equal(required({ ...full, WINDOWS_MATRIX: JSON.stringify({ shard: [...without(shard, 1), shard[0]] }) }), false, 'one shard twice, another missing');
  for (const broken of ['', '{}', '{"shard":[]}']) assert.equal(required({ ...full, WINDOWS_MATRIX: broken }), false, `Windows matrix ${broken}`);
  for (const broken of ['', '{}', '{"include":[]}']) for (const env of [full, linux]) assert.equal(required({ ...env, LINUX_MATRIX: broken }), false, `${env.LANE}: Linux matrix ${broken}`);
  assert.equal(required({ ...full, LINUX_MATRIX: newest }), false, 'no Node 24.3.0');
});
