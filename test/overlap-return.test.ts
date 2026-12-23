import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { reportStatus } from '../src/report.ts';
import { mutateTask, saveTask } from '../src/tasks.ts';
import { cli, waitFor } from './helpers.ts';
import { handoffBuild } from './overlap-fixture.ts';
import { BRIEF } from './safety-fixture.ts';

describe('a review that fails while the pipeline runs', () => {
  it('waits for the review still working, then sends all findings in one message that stops the run first; the fix starts both checks again', async () => {
    const b = await handoffBuild();
    try {
      const first = b.handoff({ 'src/App.tsx': 'export const a = 1;\n' });
      b.look();
      b.inbox();
      b.verdict(b.review(), 'FAIL - [correction:cart-total] total is a cent short');
      b.look();
      assert.deepEqual(b.inbox(), [], 'the enduser review is still working');
      b.verdict(b.review('enduser'), 'FAIL - the button does nothing');
      b.look();
      const sent = b.inbox();
      assert.equal(sent.length, 1);
      assert.match(sent[0]!, /no-mistakes axi abort[\s\S]*branch_sync\.next_action[\s\S]*Fix every finding[\s\S]*total is a cent short[\s\S]*the button does nothing/);
      b.look();
      assert.deepEqual(b.inbox(), [], 'sent once');

      const second = b.commit({ 'src/App.tsx': 'export const a = 2;\n' });
      const run = { ...b.env, FAKE_NM_RUN: `${b.branch}|`, FAKE_NM_RUN_STATUS: 'running', FAKE_NM_OUTCOME: 'none' };
      assert.throws(() => reportStatus(b.id, 'done', 'fixed', {}, run), /still runs 01FAKERUN on .*axi abort/, 'the old run still owns the branch');
      reportStatus(b.id, 'done', 'fixed', {}, { ...run, FAKE_NM_RUN_STATUS: 'cancelled', FAKE_NM_OUTCOME: 'cancelled' });
      b.look();
      assert.match(b.inbox().join(), /Run \/no-mistakes now/);
      assert.deepEqual(b.reviews().filter((r) => r.reviewHead === second).map((r) => r.role).sort(), ['enduser', 'reviewer']);
      const brief = readFileSync(join(b.env.MATE_HOME as string, 'data', b.review()!.id, 'brief.md'), 'utf8');
      assert.match(brief, new RegExp(`Check what changed since then[\\s\\S]*diff .*${first} ${second}[\\s\\S]*total is a cent short`));
      assert.match(brief, /## Intent\nwrite the member output file/);
      assert.doesNotMatch(brief, /work is ready|# Setup/, 'not what the builder said, nor its own rules');
    } finally {
      b.end();
    }
  });

  it('does not wait for a queued review, which it closes, nor longer than the limit', async () => {
    const b = await handoffBuild({ MATE_REVIEW_WAIT_SECS: '300' });
    const slow = await handoffBuild({ MATE_REVIEW_WAIT_SECS: '300' });
    try {
      b.noRoom();
      b.handoff({ 'src/App.tsx': 'x\n' });
      b.look();
      b.inbox();
      assert.deepEqual(b.reviews().map((r) => r.status), ['queued', 'queued']);
      mutateTask(b.review()!.id, () => ({ status: 'running' }), b.env); // a place freed for one of them
      b.verdict(b.review(), 'FAIL - wrong');
      b.look();
      assert.equal(b.inbox().length, 1);
      assert.equal(b.review('enduser')?.status, 'closed');

      slow.handoff({ 'src/App.tsx': 'x\n' });
      slow.look();
      slow.inbox();
      slow.verdict(slow.review(), 'FAIL - wrong');
      slow.look();
      assert.deepEqual(slow.inbox(), []);
      slow.look(Date.now() + 301_000);
      assert.equal(slow.inbox().length, 1);
      slow.verdict(slow.review('enduser'), 'FAIL - late');
      slow.look();
      assert.match(slow.inbox().join(), /late/, 'a late failure still reaches the crew member');
    } finally {
      b.end();
      slow.end();
    }
  });

  it('never merges, however green the pipeline is; a crashed review does not either', async () => {
    const b = await handoffBuild();
    try {
      const head = b.handoff();
      b.look();
      b.inbox();
      b.verdict(b.review(), 'FAIL - wrong total');
      b.deliver(head);
      assert.equal(b.verify(head).code, 0);
      assert.match(b.merge().err, /Missing or unsuccessful independent review/);
      saveTask({ ...b.review()!, status: 'failed', findings: undefined, reviewVerdict: undefined, summary: 'its tab closed' } as never, b.env);
      assert.match(b.merge().err, /Missing or unsuccessful independent review/);
      b.look();
      assert.equal(b.reviews().length, 1, 'a crashed review is for the lead');
    } finally {
      b.end();
    }
  });
});

describe('two failed review rounds', () => {
  it('stop the automatic checks and refuse another review until the user says so; roles of one commit and crashed reviews count right', async () => {
    const b = await handoffBuild();
    try {
      const round = (text: string) => {
        b.handoff({ 'src/App.tsx': `${text}\n` });
        b.look();
        b.inbox();
      };
      round('one');
      b.verdict(b.review(), 'FAIL - a');
      b.verdict(b.review('enduser'), 'FAIL - b');
      b.look();
      assert.equal(b.inbox().length, 1, 'both roles of one commit are one round');
      round('two');
      const crashed = b.review()!;
      mutateTask(crashed.id, () => ({ status: 'failed', summary: 'its tab closed' }), b.env);
      const again = cli(b.env, ['spawn', '--review', b.id]);
      assert.equal(again.code, 0, `a crashed review is no round: ${again.err}`);
      await waitFor(b.review()!.id, b.env, ['running']);
      b.verdict(b.review(), 'FAIL - c');
      b.verdict(b.review('enduser'), 'PASS - fine');
      b.look();
      assert.deepEqual(b.inbox(), [], 'the second failure goes to the user, not back');
      assert.match(cli(b.env, ['status', b.id]).out, /rounds: +2 failed review rounds of 2/);

      for (const role of [[], ['--role', 'enduser']]) {
        const refused = cli(b.env, ['spawn', '--review', b.id, ...role], 'check it');
        assert.notEqual(refused.code, 0);
        assert.match(refused.err, /2 review rounds of \S+ already failed.*ask how to go on.*--approved-round/);
      }
      // The user wants another try: the lead sends the findings and the new commit on by hand.
      const count = b.reviews().length;
      const third = b.handoff({ 'src/App.tsx': 'three\n' });
      b.look();
      assert.deepEqual([b.inbox(), b.reviews().length], [[], count], 'code starts nothing');
      const sent = cli(b.env, ['send', b.id, '--validate']);
      assert.equal(sent.code, 0, sent.err);
      assert.match(sent.out, /No review started: 2 review rounds/);
      const approved = cli(b.env, ['spawn', '--review', b.id, '--approved-round'], 'check it');
      assert.equal(approved.code, 0, approved.err);
      assert.equal(b.review()!.reviewHead, third);
      assert.match(cli(b.env, ['spawn', '--project', 'repo', '--approved-round'], BRIEF).err, /applies only to --review/);
    } finally {
      b.end();
    }
  });
});
