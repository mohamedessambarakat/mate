import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { it } from 'node:test';
import { registerCheck, scan, watchCycle } from '../src/watch.ts';
import { getTask } from '../src/tasks.ts';
import { cli, cleanup, idFrom, makeHome, waitFor } from './helpers.ts';
import { prProject, BRIEF, seed } from './safety-fixture.ts';

it('delivers a finished turn without running a due background command, including signal coalescing', async () => {
  const { dir, env: base } = makeHome();
  const env = { ...base, MATE_SIGNAL_GRACE_SECS: '0.05', MATE_WATCH_MAX_SECS: '5' };
  try {
    const marker = join(dir, 'background-ran');
    registerCheck({ name: 'slow-check', argv: [process.execPath, '-e', 'require("fs").writeFileSync(process.argv[1], "ran"); console.log("background")', marker] }, env);
    seed(env, 'finished', { status: 'done', summary: 'ready', seen: false });
    const r = await watchCycle(env);
    assert.match(r.text, /^signal: finished done/);
    assert.equal(existsSync(marker), false, 'an actionable task must not wait behind a due command');
    const wakes = scan(env);
    assert.match(wakes.map(w => w.reason).join('\n'), /background/);
    assert.equal(existsSync(marker), true, 'deferred checks run when no new local wake is ready');
  } finally {
    cleanup(dir);
  }
});

it('a slow silent check cannot hold the next check behind it in the same fleet scan', () => {
  const { dir, env } = makeHome();
  try {
    const marker = join(dir, 'next-ran');
    // Both checks are due now. The first consumes the scan budget.
    registerCheck({ name: 'a-slow', argv: [process.execPath, '-e', 'setTimeout(() => {}, 1100)'] }, env);
    registerCheck({ name: 'b-next', argv: [process.execPath, '-e', 'require("fs").writeFileSync(process.argv[1], "ran")', marker] }, env);
    assert.deepEqual(scan(env), []);
    assert.equal(existsSync(marker), false);
    assert.deepEqual(scan(env), []);
    assert.equal(existsSync(marker), true, 'the next scan runs the deferred check');
  } finally {
    cleanup(dir);
  }
});

it('mate spawn --issue reports a bounded forge timeout and can be retried', async () => {
  const p = prProject();
  try {
    const delayed = cli({ ...p.env, FAKE_GH_DELAY_MS: '1500', MATE_GH_TIMEOUT_MS: '150' }, ['spawn', '--project', 'repo', '--issue', '7'], BRIEF);
    assert.notEqual(delayed.code, 0);
    assert.match(delayed.err, /gh issue timed out after 0\.15s/);
    const retry = cli({ ...p.env, FAKE_GH_ISSUE: JSON.stringify({ title: 'Known issue', body: 'Repro', url: 'https://github.com/example/repo/issues/7' }) }, ['spawn', '--project', 'repo', '--issue', '7'], BRIEF);
    assert.equal(retry.code, 0, retry.err);
    const id = idFrom(retry.out);
    await waitFor(id, p.env, ['done', 'failed', 'blocked']);
    assert.ok(getTask(id, p.env));
  } finally {
    cleanup(p.dir);
  }
});

it('a damaged task record wakes the lead once and leaves unrelated checks untouched until restored', () => {
  const { dir, env } = makeHome();
  try {
    const marker = join(dir, 'background-ran');
    registerCheck({ name: 'background', argv: [process.execPath, '-e', 'require("fs").writeFileSync(process.argv[1], "ran")', marker] }, env);
    const task = join(env.MATE_HOME!, 'state', 'tasks', 'damaged');
    mkdirSync(task, { recursive: true });
    writeFileSync(join(task, 'task.json'), '{');
    const wakes = scan(env);
    assert.match(wakes[0]?.reason ?? '', /task state is incomplete; scheduling is paused/);
    assert.equal(existsSync(marker), false);
    assert.deepEqual(scan(env), [], 'a repeated problem is not a fresh wake');
    seed(env, 'healthy', { status: 'done', seen: true });
    assert.match(cli(env, ['status']).out, /damaged/);
    assert.equal(existsSync(marker), false);
  } finally {
    cleanup(dir);
  }
});
