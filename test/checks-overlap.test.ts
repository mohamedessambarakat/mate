import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { addCheck } from '../src/check-commands.ts';
import { loadChecks } from '../src/checks.ts';
import { writeJsonAtomic } from '../src/fsx.ts';
import { cli, cloneOf, git } from './helpers.ts';
import { handoffBuild, requestedReviewBuild } from './overlap-fixture.ts';

const PASS = 'PASS - ran it';
const add = (env: NodeJS.ProcessEnv, more: object = {}): string => {
  addCheck('repo', { kind: 'question', says: 'The greeting is friendly.', covers: ['a.txt'], ...more }, env);
  return loadChecks('repo', env).at(-1)!.id;
};
/** A browser check another build proved earlier. */
const addProvenBrowser = (env: NodeJS.ProcessEnv, covers = ['a.txt']): string => {
  const id = add(env, { says: 'The button stays in view.', covers });
  const file = join(env.MATE_HOME as string, 'data', 'checks.json');
  const store = JSON.parse(readFileSync(file, 'utf8'));
  Object.assign(store.repo.at(-1), { kind: 'browser', how: 'Open the page.' });
  writeJsonAtomic(file, store);
  return id;
};
const brief = (env: NodeJS.ProcessEnv, id: string): string => readFileSync(join(env.MATE_HOME as string, 'data', id, 'brief.md'), 'utf8');

/** A build whose project has these files on its default branch already. */
const withFiles = (files: string[]) =>
  handoffBuild({}, [], (env) => {
    const at = join(env.MATE_HOME as string, 'seed');
    const clone = cloneOf(env, 'repo');
    git(clone, 'worktree', 'add', '-q', '--detach', at, 'origin/main');
    for (const f of files) git(at, 'update-index', '--add', '--cacheinfo', `100644,${git(at, 'rev-parse', 'HEAD:a.txt').trim()},${f}`);
    git(at, 'commit', '-q', '-m', 'docs');
    git(at, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
    git(clone, 'fetch', '-q', 'origin');
  });

describe('checks in a no-mistakes build, whose reviews start by themselves', () => {
  it('starts the review a check needs, also for work that needs none otherwise, and its brief asks for the answer', async () => {
    const b = await withFiles(['docs/guide.md']);
    try {
      const question = add(b.env, { covers: ['docs/'] });
      b.handoff({ 'docs/guide.md': 'cold words\n' });
      b.look();
      assert.deepEqual(b.reviews().map((r) => [r.role, r.asks]), [['reviewer', [question]]]);
      assert.match(brief(b.env, b.review()!.id), new RegExp(`## Checks from the user's earlier corrections[\\s\\S]*${question} \\(question\\): The greeting is friendly\\. Answer \\[check:${question} pass\\]`));
      assert.match(cli(b.env, ['status', b.id]).out, new RegExp(`check: +${question} - to be answered by the reviewer review: The greeting`));
      assert.throws(() => b.verdict(b.review(), PASS), /no answer/);
      b.verdict(b.review(), `${PASS} [check:${question} pass]`);
      assert.match(cli(b.env, ['status', b.id]).out, new RegExp(`check: +${question} - pass \\(${b.review()!.id}\\)`));
    } finally {
      b.end();
    }
  });

  it('gives a browser check to the one code review, also for documentation, and a failed one goes back like any finding', async () => {
    const b = await withFiles(['docs/guide.md']);
    try {
      const id = addProvenBrowser(b.env, ['docs/']);
      b.handoff({ 'docs/guide.md': 'hidden\n' });
      b.look();
      assert.deepEqual(b.reviews().map((r) => [r.role, r.asks]), [['reviewer', [id]]]);
      assert.match(brief(b.env, b.review()!.id), new RegExp(`${id} \\(in the browser\\): The button stays in view\\. Steps: Open the page\\.`));
      b.inbox();
      assert.throws(() => b.verdict(b.review(), PASS), /no answer/);
      b.verdict(b.review(), `FAIL - it is hidden [check:${id} fail]`);
      b.look();
      assert.match(b.inbox().join(), /it is hidden/);
    } finally {
      b.end();
    }
  });

  it('a carried-over review counts for its checks, and one of only the difference is asked them again', async () => {
    const b = await handoffBuild();
    try {
      const id = add(b.env);
      const reviewed = b.handoff({ 'a.txt': 'hi\n' });
      b.look();
      b.inbox();
      b.verdict(b.review(), `${PASS} [check:${id} pass]`);
      b.verify(reviewed);
      const rebased = b.rebase(reviewed);
      b.deliver(rebased);
      b.look();
      assert.equal(b.reviews().length, 1);
      const merged = b.merge(['a.txt']);
      assert.equal(merged.code, 0, merged.err);
    } finally {
      b.end();
    }
    const c = await handoffBuild();
    try {
      const id = add(c.env);
      const reviewed = c.handoff({ 'a.txt': 'hi\n' });
      c.look();
      c.inbox();
      c.verdict(c.review(), `${PASS} [check:${id} pass]`);
      // The pipeline changes another file: the build as a whole still touches the area.
      const head = c.pipelineCommit(reviewed, { 'src/b.ts': 'export {};\n' });
      c.deliver(head);
      c.look();
      assert.deepEqual([c.review()!.reviewSince, c.review()!.asks], [reviewed, [id]]);
      assert.throws(() => c.verdict(c.review(), PASS), /no answer/);
      c.verdict(c.review(), `${PASS} [check:${id} pass]`);
      c.verify(head);
      const merged = c.merge(['a.txt', 'src/b.ts']);
      assert.equal(merged.code, 0, merged.err);
    } finally {
      c.end();
    }
  });

  it('checks added while a review runs start no other review, however many there are, and the merge says they were not asked', async () => {
    const b = await requestedReviewBuild();
    try {
      const head = b.handoff({ 'a.txt': 'hi\n' });
      b.look();
      b.inbox();
      await new Promise((r) => setTimeout(r, 5));
      const late = add(b.env);
      b.look();
      addProvenBrowser(b.env);
      b.look();
      b.verdict(b.review(), PASS);
      b.verify(head);
      b.deliver(head);
      b.look();
      b.look();
      assert.equal(b.reviews().length, 1, 'nor for the browser check');
      const merged = b.merge(['a.txt']);
      assert.equal(merged.code, 0, merged.err);
      assert.match(merged.out, new RegExp(`check ${late} was added after this build's reviews began`));
    } finally {
      b.end();
    }
  });
});
