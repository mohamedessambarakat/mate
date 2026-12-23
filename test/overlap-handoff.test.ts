import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { reportStatus } from '../src/report.ts';
import { getTask, listTasks, mutateTask } from '../src/tasks.ts';
import { scan } from '../src/watch.ts';
import { cleanup, cli, git, idFrom, makeHome, makeRepo, startBacklog, waitFor } from './helpers.ts';
import { LOOK, saveScreenshot } from './review-fixture.ts';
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
      assert.equal(b.review('enduser'), undefined, 'no user-facing file changed');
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

  it('starts the enduser review too when an interface file changed, or once the code review calls the work user-facing', async () => {
    const ui = await handoffBuild();
    const found = await handoffBuild();
    try {
      const head = ui.handoff({ 'src/App.tsx': 'export {};\n' });
      ui.look();
      assert.deepEqual(ui.reviews().map((r) => [r.role, r.reviewHead]).sort(), [['enduser', head], ['reviewer', head]]);
      found.handoff();
      found.look();
      found.verdict(found.review(), 'PASS - UI - changes what the command prints');
      found.look();
      assert.equal(found.review('enduser')?.reviewHead, found.review()!.reviewHead);
    } finally {
      ui.end();
      found.end();
    }
  });

  it('holds the enduser review of a low-risk interface change until the code review calls it user-facing', async () => {
    const cases = [
      { verdict: 'PASS - UI - adds a button', roles: ['enduser', 'reviewer'] },
      { verdict: 'PASS - INTERNAL - renames a prop', roles: ['enduser', 'reviewer'] },
      { verdict: LOOK, roles: ['reviewer'] },
    ];
    for (const { verdict, roles } of cases) {
      const b = await handoffBuild({}, ['--risk', 'low']);
      try {
        b.handoff({ 'src/App.tsx': 'export {};\n' });
        b.look();
        b.look();
        assert.deepEqual(b.reviews().map((r) => r.role), ['reviewer'], 'only the code review at first');
        saveScreenshot(b.env, b.review()!.id);
        b.verdict(b.review(), verdict);
        b.look();
        assert.deepEqual(b.reviews().map((r) => r.role).sort(), roles, verdict);
      } finally {
        b.end();
      }
    }
  });

  it('starts both reviews at once for an interface change of normal risk, or of low risk on a risky path', async () => {
    const cases: [string, Record<string, string>][] = [
      ['normal', { 'src/App.tsx': 'export {};\n' }],
      ['low', { 'src/App.tsx': 'export {};\n', 'vercel.json': '{}\n' }],
    ];
    for (const [risk, files] of cases) {
      const b = await handoffBuild({}, ['--risk', risk]);
      try {
        b.handoff(files);
        b.look();
        assert.deepEqual(b.reviews().map((r) => r.role).sort(), ['enduser', 'reviewer'], risk);
      } finally {
        b.end();
      }
    }
  });

  it('starts no enduser review from what an earlier, different commit got', async () => {
    // One whose files show the interface at low risk, and one of any risk that only the reviewer called user-facing.
    for (const [args, file] of [[['--risk', 'low'], 'src/App.tsx'], [[], 'src/a.ts']] as const) {
      const b = await handoffBuild({}, [...args]);
      try {
        const before = b.handoff({ [file]: 'export const showButton = true;\n' });
        b.look();
        b.verdict(b.review(), 'PASS - UI - adds a button');
        b.look();
        b.verdict(b.review('enduser'), 'PASS - used the button');
        const after = b.pipelineCommit(before, { [file]: 'export {};\n' });
        b.deliver(after);
        const roles = () => b.reviews().filter((r) => r.reviewHead === after).map((r) => r.role).sort();
        b.look();
        b.look();
        assert.deepEqual(roles(), ['reviewer'], `${file}: waits for the review of this commit`);
        b.verdict(b.review(), 'PASS - UI - changes the button');
        b.look();
        assert.deepEqual(roles(), ['enduser', 'reviewer'], file);
      } finally {
        b.end();
      }
    }
  });

  it('starts the enduser review again after one failed, also when no interface file changed', async () => {
    const b = await handoffBuild();
    try {
      b.handoff();
      b.look();
      b.verdict(b.review(), 'PASS - INTERNAL - ran it');
      const asked = cli(b.env, ['spawn', '--review', b.id, '--role', 'enduser'], '');
      assert.equal(asked.code, 0, asked.err);
      b.verdict(b.review('enduser'), 'FAIL - the menu does not open');
      b.look();
      b.inbox();
      const fixed = b.handoff({ 'src/a.ts': 'export const a = 2;\n' });
      b.look();
      assert.equal(b.review('enduser')?.reviewHead, fixed);
    } finally {
      b.end();
    }
  });

  it('does not wait for a code review that is not coming: documentation under an interface folder', async () => {
    const b = await handoffBuild({}, ['--risk', 'low']);
    try {
      b.handoff({ 'docs/pages/a.md': 'words\n' });
      b.look();
      assert.deepEqual(b.reviews().map((r) => r.role), ['enduser']);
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
