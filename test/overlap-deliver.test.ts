import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { cli } from './helpers.ts';
import { handoffBuild } from './overlap-fixture.ts';
import { stages, timeline } from './stage-order.ts';

const INTERNAL = 'PASS - INTERNAL - ran it';

describe('when the pipeline delivers', () => {
  it('a review that passed meanwhile lets the same commit merge at once', async () => {
    const b = await handoffBuild();
    try {
      const head = b.handoff();
      b.look();
      b.inbox();
      b.verdict(b.review(), INTERNAL);
      assert.equal(b.verify(head).code, 0, 'evidence can be recorded while the pipeline runs');
      b.deliver(head);
      const merged = b.merge();
      assert.equal(merged.code, 0, merged.err);
      assert.equal(b.reviews().length, 1);
    } finally {
      b.end();
    }
  });

  it('a clean rebase keeps the review and the evidence, and status and merge name the commit really reviewed', async () => {
    const b = await handoffBuild();
    try {
      const reviewed = b.handoff();
      b.look();
      b.inbox();
      b.verify(reviewed);
      const head = b.rebase(reviewed);
      b.deliver(head);
      // The reviewer reports only now: its verdict is about its own commit, wherever the PR is.
      b.verdict(b.review(), INTERNAL);
      b.look();
      assert.equal(b.reviews().length, 1, 'no new review');
      const line = new RegExp(`review: +reviewer \\S+ reviewed ${reviewed}; ${head.slice(0, 12)} holds the same change`);
      assert.match(cli(b.env, ['status', b.id]).out, line);
      const merged = b.merge();
      assert.equal(merged.code, 0, merged.err);
      assert.match(merged.out, line);
      assert.deepEqual([b.build().merge?.head, (b.build().merge as { reviewed?: string }).reviewed], [head, reviewed]);
    } finally {
      b.end();
    }
  });

  it('a changed head is not covered: what differs is reviewed again, and only then does it merge', async () => {
    for (const how of ['fix', 'rebase'] as const) {
      const b = await handoffBuild();
      try {
        const reviewed = b.handoff();
        b.look();
        b.inbox();
        b.verdict(b.review(), INTERNAL);
        b.verify(reviewed);
        const changed = { 'src/a.ts': 'export const a = 1; // fixed\n' };
        const head = how === 'fix' ? b.pipelineCommit(reviewed, changed) : b.rebase(reviewed, changed);
        b.deliver(head);
        assert.match(b.merge().err, /Missing or unsuccessful independent review/, how);
        b.look();
        const again = b.review()!;
        assert.deepEqual([again.reviewHead, again.reviewSince], [head, reviewed]);
        assert.match(b.merge().err, /Missing or unsuccessful independent review/, 'still working');
        b.verdict(again, INTERNAL);
        assert.match(b.merge().err, /Evidence must match/, 'and so must the evidence');
        assert.equal(b.verify(head).code, 0);
        const merged = b.merge();
        assert.equal(merged.code, 0, merged.err);
        assert.match(merged.out, new RegExp(`reviewed ${head}, checking what changed since ${reviewed.slice(0, 12)}`));
      } finally {
        b.end();
      }
    }
  });

  it('high-risk work whose code changed is reviewed in full again', async () => {
    const b = await handoffBuild({}, ['--risk', 'high']);
    try {
      const reviewed = b.handoff();
      b.look();
      b.inbox();
      b.verdict(b.review(), INTERNAL);
      const head = b.pipelineCommit(reviewed, { 'src/a.ts': 'changed\n' });
      b.deliver(head);
      b.look();
      assert.deepEqual([b.review()!.reviewHead, b.review()!.reviewSince], [head, undefined]);
    } finally {
      b.end();
    }
  });
});

describe('the order of the stages', () => {
  it('runs the review beside the pipeline, and a failed one stops it (node test/stage-order.ts prints the timelines)', async () => {
    const failed = await stages(true);
    const at = (what: string) => failed.find((s) => s.what === what)?.at;
    assert.deepEqual([at('pipeline starts'), at('review starts')], [0, 0]);
    assert.equal(at('pipeline stopped'), at('review FAIL'));
    assert.equal(failed.filter((s) => s.what.startsWith('lead turn')).length, 1, timeline('only the merge needs the lead', failed));
  });
});
