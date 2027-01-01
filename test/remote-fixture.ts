import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { codeRoot, cliPath } from '../src/paths.ts';
import { syncRemote } from '../src/remote.ts';
import { getTask } from '../src/tasks.ts';
import { cli, fakeGhEnv, fakeTreehouseEnv, makeHome, makeRepo, addOrigin, githubSource, cloneOf, tmpDir } from './helpers.ts';

const win = process.platform === 'win32';
const fakeHc = join(codeRoot, 'test', 'fake-hc.mjs');
const fakeClaudeMember = join(codeRoot, 'test', 'fake-claude-member.mjs');
export const PR_URL = 'https://github.com/example/repo/pull/7';

/** A program named claude that runs the fake Claude Code crew member. */
function claudeShim(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const shim = join(dir, win ? 'claude.cmd' : 'claude');
  writeFileSync(shim, win ? `@echo off\r\n"${process.execPath}" "${fakeClaudeMember}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${fakeClaudeMember}" "$@"\n`, { mode: 0o755 });
  return shim;
}

/**
 * A PC home, a bare "GitHub" origin with a project registered from it, and a second temporary home that plays the Mac mini: the PC's
 * hc is test/fake-hc.mjs, which runs what the PC asks for there (its own HOME, MATE_HOME, treehouse pool and gh).
 */
export function world(opts: { project?: boolean; mode?: string; satSha?: string; env?: NodeJS.ProcessEnv } = {}) {
  const shimDir = join(tmpDir('mate-remote-shim-'), 'bin');
  const { dir, env: home } = makeHome(0, [claudeShim(shimDir), '{prompt}']);
  const gh = fakeGhEnv(dir);
  const macHome = join(dir, 'mac');
  const macTools = join(dir, 'mac-tools');
  mkdirSync(macTools, { recursive: true });
  const prFile = join(dir, 'pr.json');
  const repo = makeRepo(join(dir, 'repo'));
  const bare = addOrigin(dir, repo);
  const source = githubSource(bare);
  const hcLog = join(dir, 'hc.log');
  const down = join(dir, 'hc.down');
  const satelliteEnv = {
    MATE_TERMINAL: 'test',
    MATE_CLAUDE_JSON: join(dir, 'mac-claude.json'),
    MATE_FREE_MB: '4096',
    MATE_TASKS_AXI: home.MATE_TASKS_AXI,
    MATE_NO_MISTAKES: join(dir, 'no-mistakes-not-installed'),
    NM_HOME: join(dir, 'nm-home'),
    ...fakeTreehouseEnv(macTools),
    ...gh.env,
    FAKE_GH_PR: prFile,
    FAKE_GH_ORIGIN: bare,
    PATH: `${shimDir}${delimiter}${process.env.PATH}`,
  };
  const env: NodeJS.ProcessEnv = {
    ...home,
    ...gh.env,
    FAKE_GH_PR: prFile,
    FAKE_GH_ORIGIN: bare,
    MATE_MERGE_RETRY_MS: '50',
    MATE_HC: fakeHc,
    FAKE_HC_LOG: hcLog,
    FAKE_HC_DOWN: down,
    FAKE_HC_MAC_HOME: macHome,
    FAKE_HC_CLI: cliPath,
    FAKE_HC_ENV: JSON.stringify(satelliteEnv),
    ...(opts.satSha ? { FAKE_HC_SAT_SHA: opts.satSha } : {}),
    ...opts.env,
  };
  if (opts.project !== false) {
    const added = cli(env, ['add', source, '--name', 'repo', '--mode', opts.mode ?? 'direct-PR', '--no-merge-deploys', ...(opts.mode && opts.mode !== 'direct-PR' ? [] : ['--machine', 'fake-mac'])]);
    assert.equal(added.code, 0, added.err);
  }
  return { dir, env, macHome, satHome: join(macHome, '.mate'), bare, source, prFile, hcLog, down, satelliteEnv, repo, clone: cloneOf(env, 'repo') };
}

type World = ReturnType<typeof world>;

/** Lets every MODE:hold crew member go: the PC's own, and the Mac's (its fake agent reads the gate beside the Mac's home). */
export function release(w: World): void {
  mkdirSync(w.macHome, { recursive: true });
  for (const home of [w.env.MATE_HOME as string, w.satHome]) writeFileSync(`${home}.release-held`, '');
}

export const hcCalls = (w: World): { on: string; argv: string[]; input?: string }[] => (existsSync(w.hcLog) ? readFileSync(w.hcLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
export const remoteCalls = (w: World, command: string) => hcCalls(w).filter((c) => c.argv[2] === '_remote' && c.argv[3] === command);

/** The Mac's mate, run the way hc would run it. */
export function onMac(w: World, args: string[], extra: NodeJS.ProcessEnv = {}) {
  const { MATE_TASK: _t, ...base } = w.env;
  const env = { ...base, ...JSON.parse(w.env.FAKE_HC_ENV as string), HOME: w.macHome, MATE_HOME: w.satHome, ...extra };
  const r = spawnSync(process.execPath, [cliPath, ...args], { env, encoding: 'utf8' });
  return { code: r.status ?? -1, out: r.stdout, err: r.stderr };
}

/** Sync the PC from the Mac until the task reaches one of the statuses. */
export async function pull(w: World, id: string, statuses: string[], timeoutMs = 60_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    syncRemote(w.env);
    const t = getTask(id, w.env);
    if (t && statuses.includes(t.status)) return t;
    if (Date.now() > end) throw new Error(`${id} did not reach ${statuses.join('/')} (now ${t?.status}: ${t?.summary})`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

export const BRIEF = 'Title: Remote thing\nMODE:echo\nMake the change.';
