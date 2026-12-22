import { reportStatus } from '../src/report.ts';
import { assertReviewed } from '../src/reviews.ts';
import { reviewed } from './review-fixture.ts';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { getTask } from '../src/tasks.ts';
import { cleanup } from './helpers.ts';
import { seed } from './safety-fixture.ts';

import { ready, merge, nothingMerged, RUN } from './yolo-fixture.ts';

describe('a yolo self-merge of a no-mistakes build needs a passed pipeline run for the head', () => {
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
      const build = getTask(id, p.env)!;
      const head = build.prHead!;
      const gate = (paths: string[], more = {}) => () => assertReviewed({ ...build, ...more }, head, p.env, paths);
      for (const paths of [[], ['docs/a.md', 'src/a.ts'], ['docs/FEATURE-MAP.md'], ['prompts/a.md'], ['docs/a.html']]) assert.throws(gate(paths), /independent review/, String(paths));
      assert.throws(gate(['docs/a.md'], { risk: 'high' }), /independent review/);
      // Past the review gate, documentation still needs its evidence.
      assert.throws(gate(['docs/a.md', 'README.md']), (e: Error) => !/independent review/.test(e.message));
      reviewed(p.env, id);
      assert.throws(() => assertReviewed(build, 'a'.repeat(40), p.env, []), /independent review/);
      assert.throws(() => assertReviewed(build, head, p.env, ['src/View.tsx']), /enduser/);
      const subject = { project: build.project, cwd: build.cwd, reviewOf: id, reviewHead: head };
      seed(p.env, 'second-review', { ...subject, role: 'reviewer' });
      reportStatus('second-review', 'done', 'FAIL - stale total', {}, p.env);
      for (const paths of [[], ['docs/a.md']]) assert.throws(gate(paths), /independent review/, 'a failed review counts for documentation too');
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
