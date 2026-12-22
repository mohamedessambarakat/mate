import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { cleanup } from './helpers.ts';
import { BRANCH } from './safety-fixture.ts';

import { ready, merge, REFUSED, nothingMerged, RUN, URL } from './yolo-fixture.ts';

describe('a yolo self-merge of a no-mistakes build needs a passed pipeline run for the head', () => {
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
});
