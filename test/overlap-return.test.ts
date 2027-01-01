import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { handoffHead } from '../src/landing.ts';
import { reportStatus } from '../src/report.ts';
import { mutateTask, saveTask } from '../src/tasks.ts';
import { cli, git, waitFor } from './helpers.ts';
import { requestedReviewBuild as handoffBuild, type HandoffBuild } from './overlap-fixture.ts';
import { BRIEF } from './safety-fixture.ts';

/** The environment in which no-mistakes says the last run of the build's branch was stopped with `head` as its own head. */
const stoppedAt = (b: HandoffBuild, head: string): NodeJS.ProcessEnv => ({ ...b.env, FAKE_NM_RUN: `${b.branch}|`, FAKE_NM_RUN_STATUS: 'cancelled', FAKE_NM_OUTCOME: 'cancelled', FAKE_NM_HEAD: head });
const headOf = (b: HandoffBuild): string => git(b.worktree, 'rev-parse', 'HEAD').trim();
/** The lead asks a second role to look at the same commit. */
const alsoSecurity = (b: HandoffBuild): void => {
  const asked = cli(b.env, ['spawn', '--review', b.id, '--role', 'security'], '');
  assert.equal(asked.code, 0, asked.err);
};
const contains = (b: HandoffBuild, commit: string): boolean => git(b.worktree, 'rev-list', 'HEAD').split('\n').includes(commit);

describe('a fix that leaves out what the stopped run committed', () => {
  for (const pushed of [false, true]) {
    it(`is refused with the way back when the pipeline had ${pushed ? 'pushed its commit' : 'not pushed its commit yet'}, and accepted after it`, async () => {
      const b = await handoffBuild();
      try {
        const first = b.handoff();
        b.look();
        b.verdict(b.review(), 'FAIL - wrong');
        b.look();
        b.inbox();
        // The pipeline commits in its own clone: the crew member's has that commit only once it is fetched.
        const pipeline = join(b.dir, 'pipeline');
        git(b.dir, 'clone', '-q', b.clone, pipeline);
        git(pipeline, 'fetch', '-q', b.worktree, 'HEAD');
        git(pipeline, 'checkout', '-q', '--detach', first);
        git(pipeline, 'commit', '-q', '--allow-empty', '-m', 'fix: by the pipeline');
        const theirs = git(pipeline, 'rev-parse', 'HEAD').trim();
        if (pushed) {
          git(pipeline, 'push', '-q', b.bare, `HEAD:refs/heads/${b.branch}`);
          git(b.clone, 'fetch', '-q', 'origin');
        }

        b.commit({ 'src/a.ts': 'export const a = 2;\n' });
        const mine = b.commit({ 'src/b.ts': 'export const b = 1;\n' });
        const env = stoppedAt(b, theirs);
        let refusal = '';
        assert.throws(() => reportStatus(b.id, 'done', 'fixed', {}, env), (err: Error) => Boolean((refusal = err.message)));
        assert.match(refusal, new RegExp(`up to ${theirs.slice(0, 12)}\\) that your branch does not have`));
        assert.equal(b.build().handoff, first, 'nothing was handed off');

        // The steps, taken literally: the commands it names, in its order.
        const steps = [...refusal.matchAll(/^\d\. `([^`]+)`/gm)].map((m) => m[1]!.split(' '));
        assert.deepEqual(steps, [['git', 'reset', '--hard', first], ['no-mistakes', 'axi', 'status'], ['git', 'cherry-pick', `${first}..${mine}`]]);
        git(b.worktree, ...steps[0]!.slice(1));
        git(b.worktree, 'fetch', '-q', pipeline, theirs); // what next_action does: sync, or sync --recover
        git(b.worktree, 'merge', '-q', '--ff-only', theirs);
        git(b.worktree, ...steps[2]!.slice(1));
        reportStatus(b.id, 'done', 'fixed', {}, env);
        assert.equal(b.build().handoff, headOf(b));
        assert.ok(contains(b, theirs), 'the pipeline fix is there');
        assert.equal(readFileSync(join(b.worktree, 'src/a.ts'), 'utf8').trim(), 'export const a = 2;');
        assert.equal(readFileSync(join(b.worktree, 'src/b.ts'), 'utf8').trim(), 'export const b = 1;');
      } finally {
        b.end();
      }
    });
  }

  it('does not touch a first handoff, one after a run that committed nothing, or one no-mistakes cannot speak for', async () => {
    const b = await handoffBuild();
    try {
      const other = 'c'.repeat(40);
      const first = b.commit({ 'src/a.ts': 'one\n' });
      // The gate alone, on records of its own: the crew member's tab acts on the real one in the background.
      assert.deepEqual(handoffHead(b.build(), stoppedAt(b, other)), { handoff: first }, 'an old run of the branch says nothing about a first handoff');
      const returned = { ...b.build(), handoff: first, checks: { head: first, validated: 'then', returned: 'then' } };
      const second = b.commit({ 'src/a.ts': 'two\n' });
      assert.deepEqual(handoffHead(returned, stoppedAt(b, first)), { handoff: second }, 'a clean abort');
      assert.throws(() => handoffHead(returned, stoppedAt(b, other)), /does not have/, 'the same handoff, when the run did commit');
      assert.deepEqual(handoffHead(returned, stoppedAt(b, other), true), { handoff: second }, 'the lead may go on');
      assert.deepEqual(handoffHead(returned, { ...b.env, FAKE_NM_RUN: undefined }), { handoff: second }, 'axi status fails');
      assert.deepEqual(handoffHead(returned, { ...stoppedAt(b, other), MATE_NO_MISTAKES: join(b.dir, 'not-installed.mjs') }), { handoff: second }, 'no-mistakes is missing');
    } finally {
      b.end();
    }
  });
});

describe('a review that fails while the pipeline runs', () => {
  it('waits for the review still working, then sends all findings in one message that stops the run first; the fix starts both checks again', async () => {
    const b = await handoffBuild();
    try {
      const first = b.handoff({ 'src/App.tsx': 'export const a = 1;\n' });
      b.look();
      alsoSecurity(b);
      b.inbox();
      b.verdict(b.review(), 'FAIL - total is a cent short');
      b.look();
      assert.deepEqual(b.inbox(), [], 'the security review is still working');
      b.verdict(b.review('security'), 'FAIL - the button does nothing');
      b.look();
      const sent = b.inbox();
      assert.equal(sent.length, 1);
      assert.match(sent[0]!, /no-mistakes axi abort[\s\S]*branch_sync\.next_action[\s\S]*run its command once, before you commit[\s\S]*Do not start a run yourself[\s\S]*Fix every finding[\s\S]*total is a cent short[\s\S]*the button does nothing/);
      b.look();
      assert.deepEqual(b.inbox(), [], 'sent once');

      const second = b.commit({ 'src/App.tsx': 'export const a = 2;\n' });
      const run = { ...b.env, FAKE_NM_RUN: `${b.branch}|`, FAKE_NM_RUN_STATUS: 'running', FAKE_NM_OUTCOME: 'none', FAKE_NM_HEAD: first };
      assert.throws(() => reportStatus(b.id, 'done', 'fixed', {}, run), /still runs 01FAKERUN on .*axi abort/, 'the old run still owns the branch');
      reportStatus(b.id, 'done', 'fixed', {}, { ...run, FAKE_NM_RUN_STATUS: 'cancelled', FAKE_NM_OUTCOME: 'cancelled' });
      b.look();
      assert.match(b.inbox().join(), /Run \/no-mistakes now/);
      assert.deepEqual(b.reviews().filter((r) => r.reviewHead === second).map((r) => r.role), ['reviewer']);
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
      alsoSecurity(b);
      b.inbox();
      assert.deepEqual(b.reviews().map((r) => r.status), ['queued', 'queued']);
      mutateTask(b.review()!.id, () => ({ status: 'running' }), b.env); // a place freed for one of them
      b.verdict(b.review(), 'FAIL - wrong');
      b.look();
      assert.equal(b.inbox().length, 1);
      assert.equal(b.review('security')?.status, 'closed');

      slow.handoff({ 'src/App.tsx': 'x\n' });
      slow.look();
      alsoSecurity(slow);
      slow.inbox();
      slow.verdict(slow.review(), 'FAIL - wrong');
      slow.look();
      assert.deepEqual(slow.inbox(), []);
      slow.look(Date.now() + 301_000);
      assert.equal(slow.inbox().length, 1);
      slow.verdict(slow.review('security'), 'FAIL - late');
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
      alsoSecurity(b);
      b.verdict(b.review(), 'FAIL - a');
      b.verdict(b.review('security'), 'FAIL - b');
      b.look();
      assert.equal(b.inbox().length, 1, 'both roles of one commit are one round');
      round('two');
      const crashed = b.review()!;
      mutateTask(crashed.id, () => ({ status: 'failed', summary: 'its tab closed' }), b.env);
      const again = cli(b.env, ['spawn', '--review', b.id]);
      assert.equal(again.code, 0, `a crashed review is no round: ${again.err}`);
      await waitFor(b.review()!.id, b.env, ['running']);
      b.verdict(b.review(), 'FAIL - c');
      b.look();
      assert.deepEqual(b.inbox(), [], 'the second failure goes to the user, not back');
      assert.match(cli(b.env, ['status', b.id]).out, /rounds: +2 failed review rounds of 2/);

      for (const role of [[], ['--role', 'security']]) {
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
