import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { reportStatus } from '../src/report.ts';
import { getTask, listTasks, mutateTask, saveTask } from '../src/tasks.ts';
import { scan } from '../src/watch.ts';
import { cleanup, cli, git, idFrom, makeHome, makeRepo, startBacklog, waitFor } from './helpers.ts';
import { handoffBuild } from './overlap-fixture.ts';
import { BRIEF, prProject } from './safety-fixture.ts';

const until = async (what: string, ok: () => boolean, ms = 60_000): Promise<void> => {
  for (const end = Date.now() + ms; !ok(); ) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 200));
  }
};

describe('the handoff of a no-mistakes build', () => {
  it('starts the pipeline and the code review on that commit at once, without a lead turn, and once', async () => {
    const b = await handoffBuild();
    try {
      const head = b.handoff();
      assert.deepEqual(b.look().filter((w) => w.includes(`signal: ${b.id}`)), [], 'nothing is left for the lead');
      const [validate, ...more] = b.inbox();
      assert.match(validate ?? '', /Run \/no-mistakes now/);
      assert.deepEqual(more, []);
      const review = b.review()!;
      assert.equal(review.reviewHead, head);
      assert.equal(b.build().prHead, undefined, 'long before there is a PR');
      assert.notEqual(review.cwd, b.worktree, 'in its own checkout');
      assert.equal(git(review.cwd, 'rev-parse', 'HEAD').trim(), head);
      // The same done again, and further looks, start nothing.
      reportStatus(b.id, 'done', 'work is ready', {}, b.env);
      b.look();
      b.look();
      assert.deepEqual(b.inbox(), []);
      assert.equal(b.reviews().length, 1);
    } finally {
      b.end();
    }
  });

  it('works while no lead and no watcher runs: the tab of the crew member does it', async () => {
    const b = await handoffBuild();
    try {
      const head = b.handoff();
      await until('the review starts', () => b.review()?.reviewHead === head);
      assert.match(b.inbox().join(), /Run \/no-mistakes now/);
    } finally {
      b.end();
    }
  });

  it('starts exactly one review for a change to an interface file, whatever its risk or the verdict', async () => {
    const cases: [string[], Record<string, string>, string][] = [
      [[], { 'src/App.tsx': 'export {};\n' }, 'PASS - adds a button, used it'],
      [['--risk', 'low'], { 'src/App.tsx': 'export {};\n' }, 'PASS - UI - adds a button'],
      [['--risk', 'high'], { 'src/cart.css': 'a {}\n', 'vercel.json': '{}\n' }, 'PASS - checked'],
    ];
    for (const [args, files, verdict] of cases) {
      const b = await handoffBuild({}, args);
      try {
        const head = b.handoff(files);
        b.look();
        b.look();
        b.verdict(b.review(), verdict);
        b.look();
        assert.deepEqual(b.reviews().map((r) => [r.role, r.reviewHead]), [['reviewer', head]], args.join(' '));
      } finally {
        b.end();
      }
    }
  });

  it('starts one review again for a delivered commit that differs from the reviewed one', async () => {
    const b = await handoffBuild();
    try {
      const before = b.handoff({ 'src/App.tsx': 'export const showButton = true;\n' });
      b.look();
      b.verdict(b.review(), 'PASS - used the button');
      const after = b.pipelineCommit(before, { 'src/App.tsx': 'export {};\n' });
      b.deliver(after);
      b.look();
      b.look();
      assert.deepEqual(b.reviews().map((r) => [r.role, r.reviewHead]).sort(), [['reviewer', before], ['reviewer', after]].sort());
    } finally {
      b.end();
    }
  });

  it('starts no review for documentation, also under an interface folder', async () => {
    const b = await handoffBuild({}, ['--risk', 'low']);
    try {
      b.handoff({ 'docs/pages/a.md': 'words\n' });
      b.look();
      assert.deepEqual(b.reviews(), []);
    } finally {
      b.end();
    }
  });

  it('goes on past failed enduser reviews from before the role was removed', async () => {
    const b = await handoffBuild();
    try {
      const old = (id: string, head: string) => saveTask({ ...b.build(), id, title: 'Try it', mode: undefined, status: 'done', reviewOf: b.id, role: 'enduser', reviewHead: head, reviewVerdict: 'fail', summary: 'FAIL - stuck', findings: 'FAIL - stuck' }, b.env);
      old('old-one', 'a'.repeat(40));
      old('old-two', 'b'.repeat(40));
      const head = b.handoff({ 'src/App.tsx': 'export {};\n' });
      old('old-three', head);
      b.look();
      assert.equal(b.review()?.reviewHead, head);
      const sent = b.inbox().join();
      assert.match(sent, /Run \/no-mistakes now/);
      assert.doesNotMatch(sent, /stuck/);
    } finally {
      b.end();
    }
  });

  it('refuses a handoff with uncommitted work, which neither check would see', async () => {
    const b = await handoffBuild();
    try {
      b.commit({ 'src/a.ts': 'a\n' });
      git(b.worktree, 'rm', '-q', '--cached', 'src/a.ts');
      assert.throws(() => reportStatus(b.id, 'done', 'work is ready', {}, b.env), /uncommitted changes/);
      assert.equal(b.reviews().length, 0);
    } finally {
      b.end();
    }
  });

  it('leaves a held build to the lead, and goes on once the hold is lifted', async () => {
    const b = await handoffBuild({}, [], startBacklog);
    try {
      assert.equal(cli(b.env, ['hold', b.id, '--reason', 'which color?']).code, 0);
      b.handoff();
      assert.ok(b.look().some((w) => w.startsWith(`signal: ${b.id} done`)), 'the lead is told');
      assert.deepEqual([b.inbox(), b.reviews()], [[], []]);
      assert.equal(cli(b.env, ['answer', b.id, '--release', 'blue']).code, 0);
      b.look();
      assert.match(b.inbox().join(), /Run \/no-mistakes now/);
      assert.equal(b.reviews().length, 1);
    } finally {
      b.end();
    }
  });

  it('gives the reviews it starts the settings of any crew member, hidden connectors included', async () => {
    const b = await handoffBuild();
    try {
      const file = join(b.env.MATE_HOME as string, 'config', 'config.json');
      const config = JSON.parse(readFileSync(file, 'utf8'));
      // The lead's template is a program named claude, so its sessions get a settings file.
      config.agents.claude = { member: config.agents.fake.lead };
      writeFileSync(file, JSON.stringify({ ...config, defaultAgent: 'claude', hideConnectors: ['Slack'] }));
      const byHand = idFrom(cli(b.env, ['spawn', '--scratch'], 'Title: By hand\nMODE:hold').out);
      await waitFor(byHand, b.env, ['running']);
      b.handoff();
      b.look();
      const settings = (id: string) => JSON.parse(readFileSync(join(b.env.MATE_HOME as string, 'state', 'tasks', id, 'claude-settings.json'), 'utf8'));
      const own = settings(b.review()!.id);
      assert.deepEqual(own.deniedMcpServers, [{ serverName: 'claude.ai Slack' }]);
      assert.deepEqual(own, settings(byHand));
    } finally {
      b.end();
    }
  });

  it('queues the review while there is no room for another crew member', async () => {
    const b = await handoffBuild();
    try {
      b.noRoom();
      b.handoff();
      b.look();
      assert.equal(b.review()?.status, 'queued');
      b.look();
      assert.equal(b.reviews().length, 1, 'and only once');
    } finally {
      b.end();
    }
  });

  it('wakes the lead when the crew member never picks the instruction up, and when a review cannot start', async () => {
    const b = await handoffBuild();
    try {
      writeFileSync(b.env.MATE_TREEHOUSE as string, process.platform === 'win32' ? '@exit /b 1\r\n' : '#!/bin/sh\nexit 1\n');
      b.handoff();
      const problem = new RegExp(`^check: ${b.id}: the reviewer review of .* could not start: .*mate spawn --review ${b.id}`);
      assert.equal(b.look().filter((w) => problem.test(w)).length, 1);
      assert.deepEqual(b.look(), [], 'said once');
      assert.ok(b.look(Date.now() + 130_000).some((w) => w.startsWith(`signal: ${b.id} done`)), 'the message is still unread');
    } finally {
      b.end();
    }
  });

  it('leaves no review behind when the build is closed while its checkout is being set up', async () => {
    const b = await handoffBuild({ FAKE_TREEHOUSE_GET_DELAY_MS: '3000' });
    try {
      b.handoff();
      await until('its checkout is being leased', () => /"--lease-holder","review-/.test(readFileSync(join(b.dir, 'treehouse.log'), 'utf8')));
      mutateTask(b.id, () => ({ status: 'closed' }), b.env);
      await until('the review is set up and closed again', () => b.review()?.status === 'closed');
    } finally {
      b.end();
    }
  });

  it('gives an agent that runs once its instruction as its next run, and does not loop on what that run reports', async () => {
    const p = prProject({}, 'no-mistakes');
    try {
      const id = idFrom(cli(p.env, ['spawn', '--project', 'repo'], BRIEF).out);
      await until('its second run ends', () => getTask(id, p.env)!.runs === 2 && getTask(id, p.env)!.status === 'done');
      await until('its review starts', () => listTasks(p.env).some((r) => r.reviewOf === id));
      await new Promise((r) => setTimeout(r, 3000)); // long enough for a loop to show
      assert.match(getTask(id, p.env)!.followUps.join(), /Run \/no-mistakes now/);
      assert.equal(getTask(id, p.env)!.runs, 2);
      assert.equal(listTasks(p.env).filter((r) => r.reviewOf === id).length, 1);
    } finally {
      cleanup(p.dir);
    }
  });

  it('leaves local-only builds as they were: the lead starts their review', async () => {
    const { dir, env } = makeHome();
    try {
      cli(env, ['add', makeRepo(join(dir, 'repo')), '--name', 'repo', '--mode', 'local-only']);
      const id = idFrom(cli(env, ['spawn', '--project', 'repo'], BRIEF).out);
      const t = await waitFor(id, env, ['done']);
      assert.ok(t.localDoneHead);
      assert.ok(scan(env).some((w) => w.reason.startsWith(`signal: ${id} done`)));
      assert.equal(listTasks(env).length, 1);
    } finally {
      cleanup(dir);
    }
  });
});
