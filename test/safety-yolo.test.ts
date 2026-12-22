import { reportStatus } from '../src/report.ts';
import { assertReviewed } from '../src/reviews.ts';
import { reviewed } from './review-fixture.ts';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { codeRoot } from '../src/paths.ts';
import { getTask } from '../src/tasks.ts';
import { cleanup, cli, ghCalls, git, idFrom, waitFor } from './helpers.ts';
import { seed, prProject, BRIEF, BRANCH, openPr } from './safety-fixture.ts';

describe('a yolo self-merge of a no-mistakes build needs a passed pipeline run for the head', () => {
  const fakeNm = join(codeRoot, 'test', 'fake-no-mistakes.mjs');
  const NM = BRIEF.replace('write the member output file', 'write the member output file MODE:nmship');
  const URL = 'https://github.com/example/repo/pull/7';
  const RUN = `${BRANCH}|${URL}`;

  /** A yolo no-mistakes project with an accepted done. Merges run with `run` (the fake's environment) on top of it. */
  async function ready(mode = 'no-mistakes') {
    const p = prProject({ MATE_NO_MISTAKES: fakeNm, FAKE_NM_STATE: 'up' }, mode);
    writeFileSync(p.prFile, JSON.stringify({ ...JSON.parse(openPr('x')), headRefOid: undefined }));
    const id = idFrom(cli(p.env, ['spawn', '--project', 'repo'], mode === 'no-mistakes' ? NM : BRIEF).out);
    const t = await waitFor(id, p.env, ['done', 'blocked', 'failed']);
    assert.equal(t.status, 'done', t.summary);
    return { p, id, head: git(p.bare, 'rev-parse', BRANCH).trim() };
  }
  const merge = (p: { env: NodeJS.ProcessEnv }, id: string, more: NodeJS.ProcessEnv, ...args: string[]) => cli({ ...p.env, ...more }, ['merge', id, ...args]);
  const REFUSED = /refusing a yolo self-merge of .*: .*Ask the user; only with an explicit pipeline waiver run `mate merge .* --approved --expected-head <sha> --waive-pipeline`\. Nothing was merged\./s;
  const nothingMerged = (p: { env: NodeJS.ProcessEnv; dir: string }, id: string) => {
    assert.equal(getTask(id, p.env)?.merge, undefined, 'nothing was recorded');
    assert.equal(ghCalls(join(p.dir, 'gh.log')).find((c) => c.args[1] === 'merge'), undefined, 'gh pr merge never ran');
  };

  it('refuses when no-mistakes shows no run of the branch at this head, in either status shape', async () => {
    const { p, id } = await ready();
    try {
      for (const mode of ['detail', 'table']) {
        // A run of another branch, and a run of this branch that stopped at another head, are not this head's run.
        for (const more of [{ FAKE_NM_RUN: `other/branch|${URL}` }, { FAKE_NM_RUN: RUN, FAKE_NM_HEAD: 'd'.repeat(40) }]) {
          const r = merge(p, id, { FAKE_NM_RUN_MODE: mode, ...more });
          assert.notEqual(r.code, 0, `${mode} ${JSON.stringify(more)}`);
          assert.match(r.err, REFUSED);
          assert.match(r.err, /lists no run of (feat\/write-the-file|other\/branch)? ?.*that is at head [0-9a-f]{12}.*could not be found/s);
          nothingMerged(p, id);
        }
      }
    } finally {
      cleanup(p.dir);
    }
  });

  it('refuses when the newest run at this head belongs to another PR or to none, even if an older run of the PR passed', async () => {
    const { p, id } = await ready();
    try {
      const other = merge(p, id, { FAKE_NM_RUN: `${BRANCH}|https://github.com/example/repo/pull/8` });
      assert.match(other.err, REFUSED);
      assert.match(other.err, /newest run of feat\/write-the-file at this head \(01FAKERUN\) is for https:\/\/github.com\/example\/repo\/pull\/8, not https:\/\/github.com\/example\/repo\/pull\/7/);
      for (const mode of ['detail', 'table']) {
        const r = merge(p, id, { FAKE_NM_RUN: RUN, FAKE_NM_RUN_MODE: mode, FAKE_NM_NEWER: '1' }); // a newer failed run with no PR, at the same head, sits above the passed one
        assert.notEqual(r.code, 0, mode);
        assert.match(r.err, REFUSED, mode);
        assert.match(r.err, /newest run of feat\/write-the-file at this head \(01FAKENEWER\) is for no PR, not /, mode);
        nothingMerged(p, id);
      }
    } finally {
      cleanup(p.dir);
    }
  });

  it('refuses when no-mistakes status cannot be read', async () => {
    const { p, id } = await ready();
    try {
      const unreadable = merge(p, id, {}); // the fake fails without FAKE_NM_RUN, as a repo that is not initialized does
      assert.notEqual(unreadable.code, 0);
      assert.match(unreadable.err, REFUSED);
      assert.match(unreadable.err, /no-mistakes axi status failed: error: repo not initialized/);
      const missing = merge(p, id, { MATE_NO_MISTAKES: join(p.dir, 'not-installed.mjs'), FAKE_NM_RUN: RUN });
      assert.match(missing.err, REFUSED);
      assert.match(missing.err, /no-mistakes could not be run in the worktree/);
      nothingMerged(p, id);
    } finally {
      cleanup(p.dir);
    }
  });

  it('refuses a run that did not pass cleanly, or whose status mate cannot read (no status line, no steps table, no outcome), in either status shape', async () => {
    const { p, id } = await ready();
    try {
      const running = { FAKE_NM_RUN_STATUS: 'running', FAKE_NM_OUTCOME: 'none' };
      const cases: [NodeJS.ProcessEnv, RegExp][] = [
        [{ FAKE_NM_RUN_STATUS: 'failed', FAKE_NM_OUTCOME: 'failed' }, /is failed, not passed/],
        [{ FAKE_NM_RUN_STATUS: 'cancelled', FAKE_NM_OUTCOME: 'cancelled' }, /is cancelled, not passed/],
        [{ FAKE_NM_REVIEW: 'skipped' }, /review step is skipped/],
        [{ ...running, FAKE_NM_REVIEW: 'awaiting_approval' }, /review step is awaiting_approval/],
        [{ FAKE_NM_OUTCOME: 'passed-with-override' }, /outcome is passed-with-override/],
        [{ FAKE_NM_OUTCOME: 'passed-with-skips' }, /outcome is passed-with-skips/],
        // a missing piece of the format is a refusal, never a pass: the format may have changed
        [{ FAKE_NM_RUN_STATUS: 'none' }, /run 01FAKERUN printed no status line/],
        [{ FAKE_NM_STEPS: 'none' }, /run 01FAKERUN printed no steps table/],
        [{ FAKE_NM_STEPS: 'none', FAKE_NM_OUTCOME: 'none' }, /printed no outcome line/],
        [{ FAKE_NM_OUTCOME: 'none' }, /run 01FAKERUN is completed but printed no outcome line/],
        // a run still going has not passed until it has tested and pushed and opened the PR
        [{ ...running, FAKE_NM_STEP_PUSH: 'running' }, /push step is running/],
        [{ ...running, FAKE_NM_STEP_PR: 'pending' }, /pr step is pending/],
        // ci is the only CI signal of a --no-ci project: awaiting approval, failed or absent is not green
        [{ ...running, FAKE_NM_STEP_CI: 'awaiting_approval' }, /ci step is awaiting_approval/],
        [{ ...running, FAKE_NM_STEP_CI: 'none' }, /ci step is missing/],
        [{ FAKE_NM_STEP_CI: 'failed' }, /failed ci step/],
        [{ ...running, FAKE_NM_STEP_CI: 'pending' }, /ci step is pending/],
      ];
      for (const mode of ['detail', 'table']) {
        for (const [more, why] of cases) {
          const r = merge(p, id, { FAKE_NM_RUN: RUN, FAKE_NM_RUN_MODE: mode, ...more });
          const label = `${mode} ${JSON.stringify(more)}`;
          assert.notEqual(r.code, 0, label);
          assert.match(r.err, REFUSED, label);
          assert.match(r.err, why, label);
          nothingMerged(p, id);
        }
      }
    } finally {
      cleanup(p.dir);
    }
  });

  it('merges when a passed run of this branch and PR is at the head, in either status shape; a run still in its CI monitor counts once pushed; another run\'s block in the answer is ignored', async () => {
    const monitoring = { FAKE_NM_RUN_STATUS: 'running', FAKE_NM_OUTCOME: 'none', FAKE_NM_STEP_CI: 'running' };
    for (const more of [{}, { FAKE_NM_RUN_MODE: 'table' }, monitoring, { FAKE_NM_STEP_CI: 'skipped' }, { FAKE_NM_OUTCOME: 'checks-passed' }, { FAKE_NM_RUN_MODE: 'table', FAKE_NM_ID_MISMATCH: '1' }]) {
      const { p, id, head } = await ready();
      try {
        reviewed(p.env, id);
        const r = merge(p, id, { FAKE_NM_RUN: RUN, ...more });
        assert.equal(r.code, 0, `${JSON.stringify(more)}: ${r.err}`);
        assert.match(r.out, /no-mistakes: review passed for head /);
        assert.match(r.out, /authority: yolo/);
        assert.equal(getTask(id, p.env)?.merge?.head, head);
      } finally {
        cleanup(p.dir);
      }
    }
  });

  it('approval alone cannot waive missing pipeline proof', async () => {
    const { p, id, head } = await ready();
    try {
      reviewed(p.env, id);
      assert.match(merge(p, id, {}, '--approved', '--expected-head', head).err, /waive-pipeline/);
      nothingMerged(p, id);
      const r = merge(p, id, {}, '--approved', '--expected-head', head, '--waive-pipeline');
      assert.equal(r.code, 0, r.err);
      assert.equal(getTask(id, p.env)?.merge?.authority, 'user');
      assert.equal(getTask(id, p.env)?.merge?.head, head);
    } finally {
      cleanup(p.dir);
    }
  });

  it('direct-PR yolo requires independent review even on green CI', async () => {
    const { p, id } = await ready('direct-PR');
    try {
      assert.match(merge(p, id, {}).err, /independent review/);
      reviewed(p.env, id);
      const build = getTask(id, p.env)!;
      const head = build.prHead!;
      assert.throws(() => assertReviewed(build, 'a'.repeat(40), p.env, []), /independent review/);
      assert.throws(() => assertReviewed(build, head, p.env, ['src/View.tsx']), /enduser/);
      const subject = { project: build.project, cwd: build.cwd, reviewOf: id, reviewHead: head };
      seed(p.env, 'second-review', { ...subject, role: 'reviewer' });
      reportStatus('second-review', 'done', 'FAIL - stale total', {}, p.env);
      assert.throws(() => assertReviewed(build, head, p.env, []), /independent review/);
      reportStatus('second-review', 'done', 'PASS - UI - confirmed total', {}, p.env);
      assert.throws(() => assertReviewed(build, head, p.env, []), /enduser/);
      seed(p.env, 'browser-review', { ...subject, role: 'enduser' });
      reportStatus('browser-review', 'done', 'FAIL - wrong total', {}, p.env);
      assert.throws(() => assertReviewed(build, head, p.env, []), /enduser/);
      reportStatus('browser-review', 'done', 'PASS - confirmed in browser', {}, p.env);
      const r = merge(p, id, {});
      assert.equal(r.code, 0, r.err);
      assert.doesNotMatch(r.out, /no-mistakes:/);
      assert.equal(getTask(id, p.env)?.merge?.authority, 'yolo');
    } finally {
      cleanup(p.dir);
    }
  });
});
