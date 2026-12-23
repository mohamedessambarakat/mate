import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';

/** The parsed workflow. Ruby is on GitHub's Ubuntu runners and brings a YAML parser; YAML 1.1 reads the key `on` as true. */
const { true: triggers, concurrency, jobs } = JSON.parse(
  execFileSync('ruby', ['-ryaml', '-rjson', '-e', 'puts JSON.generate(YAML.safe_load(STDIN.read))'], { input: readFileSync(new URL('./workflows/ci.yml', import.meta.url)), encoding: 'utf8' }),
);
const script = (name) => jobs[name].steps.find((step) => step.run)?.run ?? assert.fail(`no script in ${name}`);
/** The value of a GitHub expression. The ones used here mean the same in JavaScript. */
const expression = (text, contexts) => {
  const scope = { always: () => true, fromJSON: JSON.parse, ...contexts };
  // Only GitHub allows a dash in a name after a dot.
  return new Function(...Object.keys(scope), `return (${text.replaceAll(/\bneeds\.([\w-]+)/g, "needs['$1']")});`)(...Object.values(scope));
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
  const dir = mkdtempSync(join(tmpdir(), 'mate-ci-required-'));
  try {
    // A GitHub CLI that answers only for the jobs of this very run attempt.
    writeFileSync(join(dir, 'gh'), '#!/bin/sh\ncase "$2" in *repos/example/repo/actions/runs/42/attempts/3/jobs*) cat "$GH_ANSWER" ;; *) exit 1 ;; esac\n', { mode: 0o755 });
    const picked = pick("console.log('full')");
    const github = { token: 'fake', repository: 'example/repo', run_id: 42, run_attempt: 3 };
    /** The check's verdict on a lane, what GitHub says about each group of jobs, and its answer about the jobs themselves. */
    const required = ({ lane, changes = 'success', test, windows, list, answer = JSON.stringify({ total_count: list.length, jobs: list }) }) => {
      writeFileSync(join(dir, 'answer.json'), answer);
      const outputs = { ...picked, lane };
      const step = jobs.required.steps.find((candidate) => candidate.run);
      const needs = { changes: { result: changes, outputs }, test: { result: test }, 'windows-shard': { result: windows } };
      const env = Object.fromEntries(Object.entries(step.env).map(([name, field]) => [name, String(value(field, { github, needs }) ?? '')]));
      return bash(step.run, { cwd: fileURLToPath(new URL('..', import.meta.url)), env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, GH_ANSWER: join(dir, 'answer.json'), ...env } }).status === 0;
    };
    const shards = (start, count) => Array.from({ length: count }, (_, i) => ({ name: `${start}${i + 1}/${count})`, conclusion: 'success' }));
    const others = [{ name: 'changes', conclusion: 'success' }, { name: 'macos', conclusion: 'skipped' }, { name: 'required', conclusion: null }];
    const node24 = shards('test (ubuntu-latest, 24, ', 2);
    const tests = [...node24, ...shards('test (ubuntu-latest, 24.3.0, ', 3), ...shards('windows-shard (', 7)];
    const full = { lane: 'full', test: 'success', windows: 'success', list: [...others, ...tests] };
    const linux = { lane: 'linux', test: 'success', windows: 'skipped', list: [...others, ...node24, { name: 'windows-shard', conclusion: 'skipped' }] };
    const skip = { lane: 'skip', test: 'skipped', windows: 'skipped', list: [...others, { name: 'test', conclusion: 'skipped' }, { name: 'windows-shard', conclusion: 'skipped' }] };

    for (const job of tests) {
      const list = full.list.filter((other) => other !== job);
      // GitHub can call the group a success although one of its jobs was cancelled.
      for (const conclusion of ['cancelled', 'failure', 'skipped', null]) assert.equal(required({ ...full, list: [...list, { ...job, conclusion }] }), false, `${job.name} ${conclusion}`);
      assert.equal(required({ ...full, list }), false, `${job.name} missing`);
      assert.equal(required({ ...full, list: [...full.list, job] }), false, `${job.name} twice`);
    }
    for (const run of [full, linux, skip]) {
      assert.equal(required(run), true, run.lane);
      for (const result of ['failure', 'cancelled', 'skipped', 'success', '']) {
        assert.equal(required({ ...run, changes: result }), result === 'success', `${run.lane}: changes ${result}`);
        for (const group of ['test', 'windows']) assert.equal(required({ ...run, [group]: result }), result === run[group], `${run.lane}: ${group} ${result}`);
      }
      assert.equal(required({ ...run, answer: '' }), false, `${run.lane}: no answer`);
      assert.equal(required({ ...run, answer: '{"message":"Not Found"}' }), false, `${run.lane}: an error for an answer`);
      assert.equal(required({ ...run, answer: JSON.stringify({ total_count: run.list.length + 1, jobs: run.list }) }), false, `${run.lane}: part of the list`);
    }
    for (const lane of ['', 'nomac']) assert.equal(required({ ...full, lane }), false, `lane ${lane}`);
    github.run_attempt = 4;
    assert.equal(required(full), false, 'an API error');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
