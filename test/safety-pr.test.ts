import { reviewed } from './review-fixture.ts';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { codeRoot } from '../src/paths.ts';
import { getTask } from '../src/tasks.ts';
import { cleanup, cli, ghCalls, git, idFrom, taskFilePath, waitFor } from './helpers.ts';
import { prProject, BRIEF, BRANCH, openPr } from './safety-fixture.ts';

describe('a PR is tied to the task that reported it', () => {
  it('refuses a done line whose PR belongs to another repository', async () => {
    const p = prProject({ FAKE_PR_URL: 'https://github.com/evil/repo/pull/7' });
    try {
      const id = idFrom(cli(p.env, ['spawn', '--project', 'repo'], BRIEF).out);
      const t = await waitFor(id, p.env, ['done', 'blocked', 'failed']);
      assert.equal(t.status, 'blocked');
      assert.match(t.summary ?? '', /done refused: .*evil\/repo.* not of repo's repository example\/repo/);
      assert.equal(t.pr, undefined);
    } finally {
      cleanup(p.dir);
    }
  });

  it('refuses a done line whose PR head is another branch, or is not the HEAD the crew member pushed', async () => {
    for (const [pr, why] of [
      [openPr('a'.repeat(40), { headRefName: 'evil/branch' }), /done refused: .*head branch is evil\/branch, not this task's branch feat\/write-the-file/],
      [openPr('a'.repeat(40)), /done refused: .*head is a{12}, not your HEAD/],
    ] as const) {
      const p = prProject();
      try {
        writeFileSync(p.prFile, pr);
        const id = idFrom(cli(p.env, ['spawn', '--project', 'repo'], BRIEF).out);
        const t = await waitFor(id, p.env, ['done', 'blocked', 'failed']);
        assert.equal(t.status, 'blocked');
        assert.match(t.summary ?? '', why);
        assert.equal(t.pr, undefined);
      } finally {
        cleanup(p.dir);
      }
    }
  });

  it('merge refuses a PR whose head moved after the done was accepted, naming re-acceptance', async () => {
    const p = prProject();
    try {
      const id = idFrom(cli(p.env, ['spawn', '--project', 'repo'], BRIEF).out);
      const t = await waitFor(id, p.env, ['done', 'blocked', 'failed']);
      assert.equal(t.status, 'done', t.summary);
      const accepted = git(p.clone, 'rev-parse', BRANCH).trim();
      assert.equal(t.prHead, accepted, 'the accepted head is recorded');
      // The crew member pushes again after its done was accepted: the PR head is no longer the one that was checked.
      const moved = 'e'.repeat(40);
      writeFileSync(p.prFile, openPr(moved));
      const r = cli(p.env, ['merge', id]);
      assert.notEqual(r.code, 0);
      assert.match(r.err, new RegExp(`its head moved from ${accepted} to ${moved} after .*done was accepted.*report done again`));
      assert.equal(ghCalls(join(p.dir, 'gh.log')).find((c) => c.args[1] === 'merge'), undefined, 'gh pr merge never ran');
      // Naming another head than the accepted one is the user's call: yolo may not.
      assert.match(cli(p.env, ['merge', id, '--expected-head', moved]).err, /--expected-head names a head other than the accepted one.*needs a current, explicit instruction from the user/);
      assert.equal(ghCalls(join(p.dir, 'gh.log')).find((c) => c.args[1] === 'merge'), undefined);
      // The accepted head merges.
      writeFileSync(p.prFile, openPr(accepted));
      reviewed(p.env, id);
      assert.equal(cli(p.env, ['merge', id]).code, 0);
    } finally {
      cleanup(p.dir);
    }
  });

  it('merge refuses --pr from another repository, and a PR whose head branch is not the task branch', async () => {
    const p = prProject();
    try {
      const unpushed = idFrom(cli(p.env, ['spawn', '--project', 'repo'], 'Title: Unpushed\nMODE:nopush').out);
      assert.equal((await waitFor(unpushed, p.env, ['done', 'blocked', 'failed'])).status, 'blocked');
      assert.match(cli(p.env, ['merge', unpushed, '--approved', '--pr', 'https://github.com/other/repo/pull/7', '--expected-head', 'a'.repeat(40)]).err, /pull request of other\/repo, not of repo's repository example\/repo/);
      writeFileSync(p.prFile, openPr('a'.repeat(40), { headRefName: 'evil/branch' }));
      assert.match(cli(p.env, ['merge', unpushed, '--approved', '--pr', 'https://github.com/example/repo/pull/7', '--expected-head', 'a'.repeat(40)]).err, /head branch is evil\/branch, not this task's branch/);
      assert.match(cli(p.env, ['merge', unpushed, '--approved', '--pr', 'https://github.com/example/repo/pull/7']).err, /no accepted PR head/);
    } finally {
      cleanup(p.dir);
    }
  });
});

describe('a no-mistakes done is judged against the PR the pipeline pushed', () => {
  const NM_BRIEF = BRIEF.replace('write the member output file', 'write the member output file MODE:nmship MODE:pipelinefix');
  const noHead = (more: object = {}): string => JSON.stringify({ ...JSON.parse(openPr('x')), headRefOid: undefined, ...more });

  it('accepts a PR whose head holds pipeline fix commits past the worktree HEAD, records the live head and merges it', async () => {
    const p = prProject({}, 'no-mistakes');
    try {
      writeFileSync(p.prFile, noHead());
      const id = idFrom(cli(p.env, ['spawn', '--project', 'repo'], NM_BRIEF).out);
      const t = await waitFor(id, p.env, ['done', 'blocked', 'failed']);
      assert.equal(t.status, 'done', t.summary);
      const local = git(t.worktree as string, 'rev-parse', 'HEAD').trim();
      const live = git(p.bare, 'rev-parse', BRANCH).trim();
      assert.notEqual(live, local, 'the pipeline pushed a commit this worktree does not have');
      assert.equal(t.prHead, live, 'the live PR head is what was accepted, never the old local HEAD');
      // A yolo self-merge needs the pipeline's passed run for the head it merges.
      reviewed(p.env, id);
      const merged = cli({ ...p.env, MATE_NO_MISTAKES: join(codeRoot, 'test', 'fake-no-mistakes.mjs'), FAKE_NM_STATE: 'up', FAKE_NM_RUN: `${BRANCH}|https://github.com/example/repo/pull/7` }, ['merge', id]);
      assert.equal(merged.code, 0, merged.err);
      assert.equal(getTask(id, p.env)?.merge?.head, live);
      assert.equal(getTask(id, p.env)?.merge?.base, 'b'.repeat(40), "the base GitHub merged it onto");
    } finally {
      cleanup(p.dir);
    }
  });

  it('refuses, with a no-mistakes message, when the live PR cannot be read or is not the head origin has', async () => {
    for (const [pr, why] of [
      [null, /done refused: could not read .*pull\/7 .*in no-mistakes mode/],
      [noHead({ headRefOid: 'a'.repeat(40) }), /done refused: GitHub says the head of .* is a{12}, but origin\/feat\/write-the-file is/],
    ] as const) {
      const p = prProject({}, 'no-mistakes');
      try {
        if (pr) writeFileSync(p.prFile, pr);
        const id = idFrom(cli(p.env, ['spawn', '--project', 'repo'], NM_BRIEF).out);
        const t = await waitFor(id, p.env, ['done', 'blocked', 'failed']);
        if (t.status !== 'blocked') assert.fail(`${id} is ${t.status}, not blocked: ${t.summary}\n--- its output.log ---\n${readFileSync(taskFilePath(p.env, id, 'output.log'), 'utf8').slice(-1500)}`);
        assert.match(t.summary ?? '', why);
        assert.doesNotMatch(t.summary ?? '', /git push/, 'the no-mistakes contract never tells the crew member to push');
        assert.equal(t.prHead, undefined);
      } finally {
        cleanup(p.dir);
      }
    }
  });
});
