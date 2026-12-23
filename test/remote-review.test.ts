import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import * as remote from '../src/remote.ts';
import { REMOTE_UNREACHABLE_MS, syncRemote } from '../src/remote.ts';
import { terminalBackend } from '../src/terminal.ts';
import { scan } from '../src/watch.ts';
import { getTask, mutateTask } from '../src/tasks.ts';
import { cleanup, cli, waitForTabExit, git, idFrom } from './helpers.ts';
import { PR_URL, world, release, hcCalls, onMac, pull, BRIEF } from './remote-fixture.ts';

describe('remote crew members: review fixes', () => {
  it('closes a crew member whose tab died on the machine without --force: the machine fails the dead record itself, then the normal landed test runs', async () => {
    const w = world();
    try {
      const id = idFrom(cli(w.env, ['spawn', '--project', 'repo'], 'Title: Dies\nMODE:hold').out);
      const running = await pull(w, id, ['running']);
      // The tab goes away (a closed tab, a reboot): nothing on the machine notices, because a satellite never runs refresh.
      terminalBackend(w.env).close(running.endpoint!);
      const satFile = join(w.satHome, 'state', 'tasks', id, 'task.json');
      const sat = JSON.parse(readFileSync(satFile, 'utf8'));
      writeFileSync(satFile, JSON.stringify({ ...sat, startedAt: new Date(Date.now() - 3_600_000).toISOString() }));
      (await import('node:fs')).rmSync(join(w.satHome, 'state', 'tasks', id, 'heartbeat'), { force: true });
      syncRemote(w.env, Date.now() + 120_000);
      assert.equal(getTask(id, w.env)!.status, 'failed', 'the PC judged it lost');
      assert.equal(JSON.parse(readFileSync(satFile, 'utf8')).status, 'running', 'the machine still says running');
      const closed = cli(w.env, ['close', id]);
      assert.equal(closed.code, 0, closed.err);
      assert.match(closed.out, /Landed: /, 'the landed-work test ran (no --force)');
      assert.equal(getTask(id, w.env)!.status, 'closed');
      assert.equal(JSON.parse(readFileSync(satFile, 'utf8')).status, 'closed');
      // A second dead tab: stop and landed fail the record too, whatever the PC thinks.
      const two = idFrom(cli(w.env, ['spawn', '--project', 'repo'], 'Title: Dies again\nMODE:hold').out);
      terminalBackend(w.env).close((await pull(w, two, ['running'])).endpoint!);
      const twoFile = join(w.satHome, 'state', 'tasks', two, 'task.json');
      writeFileSync(twoFile, JSON.stringify({ ...JSON.parse(readFileSync(twoFile, 'utf8')), startedAt: new Date(Date.now() - 3_600_000).toISOString() }));
      (await import('node:fs')).rmSync(join(w.satHome, 'state', 'tasks', two, 'heartbeat'), { force: true });
      assert.equal(onMac(w, ['_remote', 'landed', two], {}).code, 0);
      assert.equal(JSON.parse(readFileSync(twoFile, 'utf8')).status, 'failed', 'landed fails the dead record');
      writeFileSync(twoFile, JSON.stringify({ ...JSON.parse(readFileSync(twoFile, 'utf8')), status: 'running' }));
      assert.equal(onMac(w, ['_remote', 'stop', two], {}).code, 0);
      assert.equal(JSON.parse(readFileSync(twoFile, 'utf8')).status, 'failed', 'stop does too');
    } finally {
      release(w);
      cleanup(w.dir);
    }
  });

  it('does not fail a crew member on one failed scan after a long silence, and needs three failed scans in a row measured from the start of the outage', async () => {
    const w = world();
    try {
      const id = idFrom(cli(w.env, ['spawn', '--project', 'repo'], 'Title: Quiet\nMODE:hold').out);
      await pull(w, id, ['running']);
      // The PC was asleep for an hour: the machine last answered then.
      const healthFile = join(w.env.MATE_HOME as string, 'state', 'remote', 'fake-mac.json');
      writeFileSync(healthFile, JSON.stringify({ ...JSON.parse(readFileSync(healthFile, 'utf8')), lastOkAt: Date.now() - 3_600_000 }));
      writeFileSync(w.down, '');
      const first = syncRemote(w.env);
      assert.equal(first[0]!.ok, false);
      assert.deepEqual(first[0]!.failed, [], 'the first scan after waking never fails anyone');
      assert.equal(getTask(id, w.env)!.status, 'running');
      const later = Date.now() + REMOTE_UNREACHABLE_MS + 60_000;
      assert.deepEqual(syncRemote(w.env, later)[0]!.failed, [], 'two failed scans are not enough');
      assert.deepEqual(syncRemote(w.env, later)[0]!.failed, [id], 'the third in a row, ten minutes after the outage began, is');
      // An answer in between starts the count again.
      (await import('node:fs')).rmSync(w.down);
      syncRemote(w.env);
      writeFileSync(w.down, '');
      syncRemote(w.env, later * 2);
      syncRemote(w.env, later * 2);
      assert.notEqual(getTask(id, w.env)!.status, 'failed', 'a new outage counts from its own start');
    } finally {
      release(w);
      cleanup(w.dir);
    }
  });

  it('checks a PR head again when the machine reports a new finished turn, even the same head that was refused before', async () => {
    const w = world();
    try {
      const id = idFrom(cli(w.env, ['spawn', '--project', 'repo'], 'Title: Hold\nMODE:hold').out);
      await pull(w, id, ['running']);
      // A commit that is on no branch of origin yet (a fetch that failed a moment ago looks the same).
      writeFileSync(join(w.repo, 'later.txt'), 'later\n');
      git(w.repo, 'add', '.');
      git(w.repo, 'commit', '-q', '-m', 'feat: later');
      const head = git(w.repo, 'rev-parse', 'HEAD').trim();
      // Under the record's lock: the crew member's tab may still be writing its pid there.
      const report = (seen: number) => mutateTask(id, () => ({ status: 'done', summary: `PR ${PR_URL}`, pr: PR_URL, prHead: head, statusSeen: seen }), { ...w.satelliteEnv, MATE_HOME: w.satHome });
      report(10);
      syncRemote(w.env);
      assert.equal(getTask(id, w.env)!.status, 'blocked');
      assert.equal(getTask(id, w.env)!.prHead, undefined);
      // The head reaches origin, and the crew member reports done again with the same head.
      git(w.repo, 'push', '-q', 'origin', `HEAD:refs/heads/${getTask(id, w.env)!.branch}`);
      syncRemote(w.env);
      assert.equal(getTask(id, w.env)!.status, 'blocked', 'an unchanged report is not judged again');
      report(11);
      syncRemote(w.env);
      const t = getTask(id, w.env)!;
      assert.equal(t.status, 'done', t.summary);
      assert.equal(t.prHead, head, 'the same head is accepted now that origin has it');
      assert.equal(t.pr, PR_URL);
    } finally {
      release(w);
      cleanup(w.dir);
    }
  });

  it('keeps local commands off the machine: a task that is not remote never syncs, the export call is short, and wait syncs at most every 15 s', async () => {
    const w = world();
    try {
      assert.equal(cli(w.env, ['add', w.source, '--name', 'local', '--mode', 'direct-PR']).code, 0);
      const local = idFrom(cli(w.env, ['spawn', '--project', 'local'], 'Title: Local\nMODE:hold').out);
      const id = idFrom(cli(w.env, ['spawn', '--project', 'repo'], 'Title: Remote\nMODE:hold').out);
      await pull(w, id, ['running']);
      writeFileSync(w.down, '');
      writeFileSync(w.hcLog, '');
      for (const args of [['send', local, 'hello'], ['status', local], ['control', local, 'interrupt'], ['merge', local], ['close', local]]) cli(w.env, args);
      assert.deepEqual(hcCalls(w), [], 'no command about a local task asked the machine anything');
      cli(w.env, ['status', id]);
      const asked = hcCalls(w) as unknown as { timeout: number }[];
      assert.ok(asked.length >= 1, 'a remote task is asked about');
      assert.ok(asked.every((c) => c.timeout <= 8), `every call of a sync is short: ${asked.map((c) => c.timeout).join(', ')}`);
      // wait's loop: a second sync within 15 s is skipped.
      writeFileSync(w.hcLog, '');
      const throttled = (remote as unknown as { syncRemoteThrottled: (env: NodeJS.ProcessEnv, minMs: number, now: number) => unknown }).syncRemoteThrottled;
      assert.equal(typeof throttled, 'function');
      const t0 = Date.now() + 1_000_000;
      throttled(w.env, 15_000, t0);
      const calls = hcCalls(w).length;
      throttled(w.env, 15_000, t0 + 2_000);
      assert.equal(hcCalls(w).length, calls, 'not again after 2 s');
      throttled(w.env, 15_000, t0 + 16_000);
      assert.ok(hcCalls(w).length > calls, 'again after 16 s');
    } finally {
      release(w);
      cleanup(w.dir);
    }
  });

  it('ignores the exit of an older run: a tab that records its end after a new run began does not fail the new run', async () => {
    const w = world();
    try {
      const id = idFrom(cli(w.env, ['spawn', '--project', 'repo'], 'Title: Race\nMODE:hold\nMODE:fail').out);
      const satellite = { ...w.satelliteEnv, MATE_HOME: w.satHome };
      // The PC can show "running" before the satellite tab has started the old session.
      const deadline = Date.now() + 30_000;
      while (!getTask(id, satellite)?.sessionStarted && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.ok(getTask(id, satellite)?.sessionStarted, 'old session started on the satellite');
      // A new run has begun on the machine (beginRun bumps runs) while the old session is still ending.
      mutateTask(id, () => ({ runs: 2 }), satellite);
      release(w);
      // The PC's fake backend owns the detached process running the satellite tab.
      await waitForTabExit(id, w.env);
      const after = getTask(id, satellite)!;
      assert.equal(after.status, 'running', after.summary);
    } finally {
      release(w);
      cleanup(w.dir);
    }
  });

  it('control exit stays what the PC recorded: the machine records the same stop, so the dying session does not turn it into failed', async () => {
    const w = world();
    try {
      const id = idFrom(cli(w.env, ['spawn', '--project', 'repo'], 'Title: Stop\nMODE:hold\nMODE:fail').out);
      await pull(w, id, ['running']);
      const exit = cli(w.env, ['control', id, 'exit']);
      assert.equal(exit.code, 0, exit.err);
      await waitForTabExit(id, w.env);
      await new Promise((r) => setTimeout(r, 1000));
      const wakesBefore = scan(w.env).length;
      syncRemote(w.env);
      const t = getTask(id, w.env)!;
      assert.equal(t.status, 'blocked', t.summary);
      assert.match(t.summary ?? '', /^Stopped by mate \(control exit\)/);
      assert.equal(JSON.parse(readFileSync(join(w.satHome, 'state', 'tasks', id, 'task.json'), 'utf8')).status, 'blocked');
      assert.equal(scan(w.env).filter((x) => x.reason.includes(id)).length, 0, `no wake for it (${wakesBefore} before)`);
    } finally {
      release(w);
      cleanup(w.dir);
    }
  });

  it('only checks a commit out on the machine once a branch of origin has it (git branch -r --contains), and refuses otherwise', () => {
    const want = 'c'.repeat(40);
    const w = world({ satSha: 'd'.repeat(40), env: { MATE_CODE_SHA: want, FAKE_HC_NO_SHA: '1' } });
    try {
      const refused = cli(w.env, ['spawn', '--project', 'repo'], BRIEF);
      assert.notEqual(refused.code, 0);
      assert.match(refused.err, /is not on origin, so fake-mac cannot run it/);
      const git = hcCalls(w).filter((c) => c.argv[0] === 'git').map((c) => c.argv.slice(3).join(' '));
      assert.ok(git.some((g) => g.startsWith(`branch -r --contains ${want}`)));
      assert.ok(!git.some((g) => g.startsWith('checkout')), 'never checked out');
    } finally {
      cleanup(w.dir);
    }
  });
});
