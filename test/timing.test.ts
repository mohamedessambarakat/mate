import { it } from 'node:test';
import assert from 'node:assert/strict';
import { claimTaskDir, mutateTask, requireTask, saveTask, type Task } from '../src/tasks.ts';
import { prWatch } from '../src/merge.ts';
import { recordGreenChecks } from '../src/timing.ts';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openPr, seed } from './safety-fixture.ts';
import { cleanup, cli, fakeGhEnv, makeHome } from './helpers.ts';

it('shows observed lifecycle milestones in order, with separate overlapping work', t => {
  const { dir, env } = makeHome();
  t.after(() => cleanup(dir));
  const at = (seconds: number): string => new Date(Date.UTC(2026, 0, 1) + seconds * 1000).toISOString();
  const head = 'a'.repeat(40);
  const id = 'build', review = 'review';
  for (const name of [id, review]) claimTaskDir(name, env);
  saveTask({ id, createdAt: at(0), updatedAt: at(0), status: 'queued' } as Task, env);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(at(2)) });
  mutateTask(id, () => ({ startedAt: at(2), status: 'running' }), env);
  t.mock.timers.tick(3000);
  mutateTask(id, () => ({ pr: 'https://github.com/sample/project/pull/1', prHead: head, status: 'done' }), env);
  saveTask({ id: review, createdAt: at(6), status: 'running', reviewOf: id, reviewHead: head } as Task, env);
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
    id, createdAt: '2026-01-01T00:00:00.000Z', status: 'done',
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

it('tracks explicit corrections and validation separately from generic follow-ups', t => {
  const { dir, env } = makeHome();
  t.after(() => cleanup(dir));
  const id = 'build';
  seed(env, id, { mode: 'no-mistakes', status: 'done' });
  for (const message of ['please check again', '--validate', '[correction:layout] first', '[correction:layout] again']) {
    const r = cli(env, ['send', id, message]);
    assert.equal(r.code, 0, r.err);
  }
  const result = cli(env, ['timing', id]);
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /Validation request recorded/);
  assert.match(result.out, /First tagged correction sent/);
  assert.match(result.out, /Latest tagged correction sent \(2 total\)/);
  assert.doesNotMatch(result.out, /please check again|layout/);
});
