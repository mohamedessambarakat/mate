import { reportStatus } from '../src/report.ts';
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
        reviewed(p.env, id, false); // record evidence without creating a reviewer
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

  it('direct-PR yolo accepts green CI and evidence without a routine independent review', async () => {
    const { p, id } = await ready('direct-PR');
    try {
      reviewed(p.env, id, false);
      const r = merge(p, id, {});
      assert.equal(r.code, 0, r.err);
      assert.doesNotMatch(r.out, /no-mistakes:/);
      assert.equal(getTask(id, p.env)?.merge?.authority, 'yolo');
    } finally {
      cleanup(p.dir);
    }
  });

  for (const role of ['reviewer', 'security']) it(`an explicitly requested ${role} review still gates the accepted direct-PR head`, async () => {
    const { p, id } = await ready('direct-PR');
    try {
      reviewed(p.env, id, false);
      const build = getTask(id, p.env)!;
      const head = build.prHead!;
      const subject = { project: build.project, cwd: build.cwd, reviewOf: id, reviewHead: head };
      seed(p.env, 'second-review', { ...subject, role });
      reportStatus('second-review', 'done', 'FAIL - stale total', {}, p.env);
      assert.match(merge(p, id, {}).err, role === 'reviewer' ? /independent review/ : /requested security review/);
      nothingMerged(p, id);
      reportStatus('second-review', 'done', 'PASS - confirmed total', {}, p.env);
      const r = merge(p, id, {});
      assert.equal(r.code, 0, r.err);
    } finally {
      cleanup(p.dir);
    }
  });
});
