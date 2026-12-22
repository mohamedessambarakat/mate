import { reviewed } from './review-fixture.ts';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { getTask } from '../src/tasks.ts';
import { cleanup, cli, git } from './helpers.ts';
import { BRANCH } from './safety-fixture.ts';

import { accepted, rebase, URL, DONE } from './pipeline-rebase-fixture.ts';

describe('a no-mistakes pipeline rebase moves the PR head off the worktree HEAD', () => {
  it('a clean rebase (same content) is accepted by a fresh done and merges; merge named the new head before that', async () => {
    const { p, id, t } = await accepted();
    try {
      const live = rebase(p, 'clean');
      const old = git(t.worktree as string, 'rev-parse', 'HEAD').trim();
      assert.notEqual(old, live);
      const refused = cli(p.env, ['merge', id]);
      assert.match(refused.err, new RegExp(`its head moved from ${t.prHead} to ${live}.*no-mistakes.*git checkout --detach ${live}`));
      assert.doesNotMatch(refused.err, /axi sync/);
      const again = cli(p.env, ['report', 'done', DONE, '--task', id]);
      assert.equal(again.code, 0, again.err);
      assert.equal(getTask(id, p.env)?.prHead, live);
      reviewed(p.env, id);
      const merged = cli({ ...p.env, FAKE_NM_RUN: `${BRANCH}|${URL}` }, ['merge', id]); // a yolo self-merge needs the pipeline's passed run for this head
      assert.equal(merged.code, 0, merged.err);
      assert.equal(getTask(id, p.env)?.merge?.head, live);
    } finally {
      cleanup(p.dir);
    }
  });

  it('a rebase that resolved conflicts is accepted when no-mistakes reports the run that pushed the live head, in either status shape', async () => {
    for (const mode of ['detail', 'table']) {
      const { p, id } = await accepted();
      try {
        const live = rebase(p, 'conflict');
        const run = { FAKE_NM_RUN: `${BRANCH}|${URL}`, FAKE_NM_RUN_MODE: mode };
        // A run of another PR, or one whose head is not the live head, proves nothing.
        assert.match(cli({ ...p.env, ...run, FAKE_NM_RUN: `${BRANCH}|https://github.com/example/repo/pull/8` }, ['report', 'done', DONE, '--task', id]).err, /done refused/, mode);
        const r = cli({ ...p.env, ...run }, ['report', 'done', DONE, '--task', id]);
        assert.equal(r.code, 0, `${mode}: ${r.err}`);
        assert.equal(getTask(id, p.env)?.prHead, live, mode);
      } finally {
        cleanup(p.dir);
      }
    }
  });

  it('refuses when neither the content nor a pipeline run vouches for the live head; checking out the live head then passes, and merges', async () => {
    const { p, id, t } = await accepted();
    try {
      const live = rebase(p, 'conflict');
      for (const env of [p.env]) { // status unreadable here: the advice stays (a readable status with no vouching run is the next test)
        const r = cli(env, ['report', 'done', DONE, '--task', id]);
        assert.notEqual(r.code, 0);
        assert.match(r.err, new RegExp(`done refused: .*${live.slice(0, 12)}.*git checkout --detach ${live}`));
        assert.doesNotMatch(r.err, /axi sync/);
      }
      assert.equal(getTask(id, p.env)?.prHead, t.prHead, 'nothing was accepted');
      git(t.worktree as string, 'checkout', '-q', '--detach', live);
      assert.equal(cli(p.env, ['report', 'done', DONE, '--task', id]).code, 0);
      reviewed(p.env, id);
      const merged = cli({ ...p.env, FAKE_NM_RUN: `${BRANCH}|${URL}` }, ['merge', id]); // a yolo self-merge needs the pipeline's passed run for this head
      assert.equal(merged.code, 0, merged.err);
    } finally {
      cleanup(p.dir);
    }
  });
});
