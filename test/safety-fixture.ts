import assert from 'node:assert/strict';
import { join } from 'node:path';
import { claimTaskDir, saveTask, type Task } from '../src/tasks.ts';
import { addOrigin, cli, cloneOf, fakeGhEnv, githubSource, makeHome, makeRepo } from './helpers.ts';

export function seed(env: NodeJS.ProcessEnv, id: string, patch: Partial<Task> = {}): void {
  const now = new Date().toISOString();
  assert.ok(claimTaskDir(id, env));
  saveTask({ id, title: id, project: '(scratch)', agent: 'fake', cwd: '.', repo: null, worktree: null, branch: null, baseSha: null, status: 'running', createdAt: now, updatedAt: now, startedAt: now, runs: 1, followUps: [], seen: true, ...patch }, env);
}

/** A direct-PR project whose origin is github.com/example/repo (really a local bare repo), with the fake gh answering from `prFile`. */
export function prProject(extra: NodeJS.ProcessEnv = {}, mode = 'direct-PR', productionKnown = true) {
  const { dir, env: base } = makeHome();
  const gh = fakeGhEnv(dir);
  const prFile = join(dir, 'pr.json');
  const repo = makeRepo(join(dir, 'repo'));
  const bare = addOrigin(dir, repo);
  const env: NodeJS.ProcessEnv = { ...base, ...gh.env, FAKE_GH_PR: prFile, FAKE_GH_ORIGIN: bare, MATE_MERGE_RETRY_MS: '50', ...extra };
  const source = githubSource(bare);
  assert.equal(cli(env, ['add', source, '--name', 'repo', '--mode', mode, '--yolo', ...(productionKnown ? ['--no-merge-deploys'] : [])]).code, 0);
  return { dir, env, prFile, bare, source, clone: cloneOf(env, 'repo') };
}

export const BRIEF = "Title: Write the file\n## Intent\nwrite the member output file\n## mate spec\nKeep it to one file.\n- [ ] output\n";
export const BRANCH = 'feat/write-the-file';
export const openPr = (head: string, more: object = {}): string =>
  JSON.stringify({ state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', headRefOid: head, headRefName: BRANCH, baseRefName: 'main', baseRefOid: 'b'.repeat(40), statusCheckRollup: [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2026-11-22T10:00:00Z' }], ...more });
