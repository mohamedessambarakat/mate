import { markRequest, startRequest } from '../src/turnaround.ts';
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { claimTaskDir, mutateTask, requireTask, saveTask, type Task } from '../src/tasks.ts';
import { satellitePath } from '../src/config.ts';
import { prWatch } from '../src/merge.ts';
import { recordGreenChecks } from '../src/timing.ts';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BRIEF, openPr, prProject, seed } from './safety-fixture.ts';
import { cleanup, cli, fakeGhEnv, makeHome, makeRepo, waitFor } from './helpers.ts';

it('shows observed lifecycle milestones in order, with separate overlapping work', t => {
  const { dir, env } = makeHome();
  t.after(() => cleanup(dir));
  const at = (seconds: number): string => new Date(Date.UTC(2026, 0, 1) + seconds * 1000).toISOString();
  const head = 'a'.repeat(40);
  const id = 'build', review = 'review';
  for (const name of [id, review]) claimTaskDir(name, env);
  saveTask({ id, title: id, project: 'shop', agent: 'fake', cwd: dir, repo: null, worktree: null, branch: null, baseSha: null, createdAt: at(0), updatedAt: at(0), status: 'queued', runs: 0, followUps: [], seen: true } as Task, env);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(at(2)) });
  mutateTask(id, () => ({ startedAt: at(2), status: 'running' }), env);
  t.mock.timers.tick(3000);
  mutateTask(id, () => ({ pr: 'https://github.com/sample/project/pull/1', prHead: head, status: 'done' }), env);
  saveTask({ id: review, title: review, project: 'shop', agent: 'fake', cwd: dir, repo: null, worktree: null, branch: null, baseSha: null, createdAt: at(6), updatedAt: at(6), status: 'running', runs: 1, followUps: [], seen: true, reviewOf: id, reviewHead: head } as Task, env);
  t.mock.timers.tick(2000);
  recordGreenChecks(requireTask(id, env), 'b'.repeat(40), env);
  recordGreenChecks(requireTask(id, env), head, env);
  t.mock.timers.tick(6000);
  recordGreenChecks(requireTask(id, env), head, env);
  mutateTask(review, () => ({ status: 'done' }), env);
  mutateTask(id, () => ({ merge: { at: at(20), head, authority: 'forge', how: 'merged on GitHub' } }), env);
  const result = cli(env, ['timing', id]);
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /\+2s  First tab launch recorded/);
  assert.match(result.out, /\+5s  PR recorded/);
  assert.match(result.out, /\+6s  Review review created[\s\S]*\+7s  Green CI first observed[\s\S]*\+13s  Review review done accepted[\s\S]*\+20s  Merge recorded/);
  assert.doesNotMatch(result.out, /https:\/\/|Validation request/);
});

it('prints only known milestones for older records', t => {
  const { dir, env } = makeHome();
  t.after(() => cleanup(dir));
  const id = 'old';
  claimTaskDir(id, env);
  saveTask({
    id, title: id, project: 'shop', agent: 'fake', cwd: dir, repo: null, worktree: null, branch: null, baseSha: null, runs: 1, followUps: [], seen: true, createdAt: '2026-01-01T00:00:00.000Z', status: 'done',
    startedAt: '2026-01-01T00:00:07.000Z', updatedAt: '2026-01-01T03:00:00.000Z',
  } as Task, env);
  const result = cli(env, ['timing', id]);
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /\+0s  Task created/);
  assert.doesNotMatch(result.out, /launch recorded|Done accepted|Merge recorded/);
});

it('only records a green check observation for the accepted PR revision', t => {
  const { dir, env: base } = makeHome();
  t.after(() => cleanup(dir));
  const id = 'build';
  const head = 'a'.repeat(40);
  const prFile = join(dir, 'pr.json');
  const env = { ...base, ...fakeGhEnv(dir).env, FAKE_GH_PR: prFile };
  seed(env, id, { pr: 'https://github.com/example/repo/pull/1', prHead: head });
  writeFileSync(prFile, openPr(head, { statusCheckRollup: [] }));
  prWatch(id, env);
  writeFileSync(prFile, openPr('b'.repeat(40)));
  assert.match(prWatch(id, env).sig, /^green:/);
  assert.doesNotMatch(cli(env, ['timing', id]).out, /Green CI/);
  writeFileSync(prFile, openPr(head));
  prWatch(id, env);
  assert.match(cli(env, ['timing', id]).out, /Green CI first observed/);
});

it('tracks corrections that became checks and validation separately from generic follow-ups', t => {
  const { dir, env } = makeHome();
  t.after(() => cleanup(dir));
  const id = 'build';
  assert.equal(cli(env, ['add', makeRepo(join(dir, 'shop'))]).code, 0);
  seed(env, id, { mode: 'no-mistakes', status: 'done', project: 'shop' });
  const check = (says: string) => ['checks', 'shop', 'add', '--kind', 'question', '--says', says, '--covers', 'a.txt', '--build', id];
  for (const args of [['send', id, 'please check again'], ['send', id, '--validate'], check('The layout has no gap.'), check('Every price shows its currency.')]) {
    const r = cli(env, args);
    assert.equal(r.code, 0, r.err);
  }
  const result = cli(env, ['timing', id]);
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /Validation request recorded/);
  assert.match(result.out, /First correction recorded/);
  assert.match(result.out, /Latest correction recorded \(2 total\)/);
  assert.doesNotMatch(result.out, /please check again|layout/);
});

it('measures request, briefing and confirmed user waits through a recorded merge', t => {
  const { dir, env } = makeHome();
  t.after(() => cleanup(dir));
  const start = Date.parse('2026-01-01T00:00:00Z');
  const at = (seconds: number) => new Date(start + 1000 * seconds).toISOString();
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const token = startRequest(true, env, true);
  t.mock.timers.tick(15_000);
  markRequest(token, 'brief', env);
  t.mock.timers.tick(15_000);
  markRequest(token, 'wait', env);
  t.mock.timers.tick(1_200_000);
  markRequest(token, 'resume', env);
  seed(env, 'build', { createdAt: at(1250), requestTiming: token, mode: 'direct-PR',
    merge: { at: at(1300), head: 'a'.repeat(40), authority: 'forge', how: 'merged on GitHub' } });
  const task = cli(env, ['timing', 'build']);
  assert.equal(task.code, 0, task.err);
  assert.match(task.out, /\+15s  Briefing started/);
  assert.match(task.out, /Request to recorded merge: 1300\.0s\. Excluding confirmed user waits: 100\.0s/);
  assert.match(task.out, /Confirmed user wait time: 1200\.0s/);
  assert.match(task.out, /post-merge outcome: unknown/);
  const baseline = cli(env, ['timing', 'baseline']);
  assert.match(baseline.out, /under 15 minutes: 0\/1 \(0\.0%\)/);
  assert.match(baseline.out, /Excluding confirmed user waits: 1\/1 \(100\.0%\)/);
  assert.match(baseline.out, /0 control interrupts, 1 user waits/);
  assert.match(baseline.out, /0 confirmed clean, 1 unknown/);
  for (const incident of ['reopened', 'user-fix', 'unknown']) {
    assert.equal(cli(env, ['timing', 'outcome', 'build', incident]).code, 0);
  }
  assert.match(cli(env, ['timing', 'baseline']).out, /reopened: 1 confirmed[\s\S]*user-fix: 1 confirmed/);
});

it('keeps the latest ten routine builds and omits unresolved waits from adjusted percentages', t => {
  const { dir, env } = makeHome();
  t.after(() => cleanup(dir));
  const start = new Date('2026-01-01T00:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now: start.getTime() });
  const tokens = Array.from({ length: 11 }, () => startRequest(true, env));
  const open = tokens[10]!;
  markRequest(open, 'wait', env);
  for (let i = 0; i < 11; i++) {
    const createdAt = new Date(start.getTime() + i * 60_000).toISOString();
    const at = new Date(start.getTime() + 900_000).toISOString();
    seed(env, 'build-' + i, { createdAt, mode: 'direct-PR', requestTiming: tokens[i],
      merge: { at, head: 'a'.repeat(40), authority: 'forge', how: 'merged on GitHub' } });
  }
  seed(env, 'uncounted', { mode: 'direct-PR', requestTiming: open, risk: 'high' });
  const result = cli(env, ['timing', 'baseline']);
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /latest 10\/10/);
  assert.match(result.out, /under 15 minutes: 0\/10 \(0\.0%\)/);
  assert.match(result.out, /Excluding confirmed user waits: 0\/9 \(0\.0%\)/);
  assert.match(result.out, /merged with unresolved user waits: 1/);
  assert.match(result.out, /0 confirmed clean, 10 unknown/);
});

it('records start tokens at the CLI and protects writes from crew', t => {
  const { dir, env } = makeHome();
  t.after(() => cleanup(dir));
  const result = cli(env, ['timing', 'start', '--routine']);
  assert.equal(result.code, 0, result.err);
  const token = result.out.trim();
  assert.match(token, /^[0-9a-f-]{36}$/);
  assert.equal(cli(env, ['timing', 'brief', token]).code, 0);
  const crew = { ...env, MATE_TASK: 'worker' };
  assert.match(cli(crew, ['timing', 'wait', token]).err, /crew member/);
  assert.match(cli(crew, ['timing', '--routine', 'start']).err, /crew member/);
  assert.match(cli(crew, ['timing', '--', 'wait', token]).err, /crew member/);
  assert.match(cli(env, ['timing', 'wait', '../escape']).err, /Expected a request token/);
  writeFileSync(satellitePath(env), '{}');
  assert.match(cli(env, ['timing', '--routine', 'start']).err, /satellite home/);
  assert.match(cli(env, ['timing', '--', 'wait', token]).err, /satellite home/);
  assert.equal(cli(env, ['timing', 'baseline']).code, 0);
});

it('binds a start token through spawn and rejects its reuse', async t => {
  const { dir, env, source } = prProject({}, 'local-only');
  t.after(() => cleanup(dir));
  assert.ok(source);
  const token = cli(env, ['timing', 'start', '--routine']).out.trim();
  const args = ['spawn', '--project', 'repo', '--type', 'fix', '--request', token];
  const first = cli(env, args, BRIEF);
  assert.equal(first.code, 0, first.err);
  const id = /task:\s+(\S+)/.exec(first.out)?.[1];
  assert.ok(id, first.out);
  const second = cli(env, args, BRIEF);
  assert.match(second.err, /request token is already linked/);
  const timing = cli(env, ['timing', id]);
  assert.match(timing.out, /Request start recorded[\s\S]*Briefing started[\s\S]*Task created/);
  await waitFor(id, env, ['done', 'blocked', 'failed']);
});
