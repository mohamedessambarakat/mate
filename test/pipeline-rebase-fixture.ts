/** Shared by the pipeline rebase tests, which are split over files so the test runner can run them side by side. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { codeRoot } from '../src/paths.ts';
import { cli, git, idFrom, waitFor } from './helpers.ts';
import { prProject, BRIEF, BRANCH, openPr } from './safety-fixture.ts';

export const fakeNm = join(codeRoot, 'test', 'fake-no-mistakes.mjs');
export const NM = BRIEF.replace('write the member output file', 'write the member output file MODE:nmship');
export const URL = 'https://github.com/example/repo/pull/7';
export const DONE = `PR ${URL} checks green`;

/** A no-mistakes project with an accepted done; the PR's head is whatever the pushed branch holds. */
export async function accepted() {
  const p = prProject({ MATE_NO_MISTAKES: fakeNm, FAKE_NM_STATE: 'up' }, 'no-mistakes');
  writeFileSync(p.prFile, JSON.stringify({ ...JSON.parse(openPr('x')), headRefOid: undefined }));
  const id = idFrom(cli(p.env, ['spawn', '--project', 'repo'], NM).out);
  const t = await waitFor(id, p.env, ['done', 'blocked', 'failed']);
  assert.equal(t.status, 'done', t.summary);
  assert.equal(t.prHead, git(p.bare, 'rev-parse', BRANCH).trim());
  return { p, id, t };
}

/** What a pipeline rebase or its CI monitor pushes: a commit on main's tip, force-pushed over the PR branch. A clean rebase keeps the content; a conflict resolved by hand changes a file the crew member wrote. */
export function rebase(p: { dir: string; clone: string }, how: 'clean' | 'conflict' | 'drop'): string {
  git(p.clone, 'fetch', '-q', 'origin');
  const main = git(p.clone, 'rev-parse', 'origin/main').trim();
  const head = git(p.clone, 'rev-parse', `origin/${BRANCH}`).trim();
  let tree = git(p.clone, 'rev-parse', `${head}^{tree}`).trim();
  if (how === 'conflict') {
    const index = join(p.dir, 'rebase.index');
    const g = (args: string[], input?: string) => execFileSync('git', args, { cwd: p.clone, encoding: 'utf8', input, env: { ...process.env, GIT_INDEX_FILE: index } }).trim();
    g(['read-tree', head]);
    const blob = g(['hash-object', '-w', '--stdin'], 'resolved by hand\n');
    g(['update-index', '--add', '--cacheinfo', `100644,${blob},member-output.txt`]);
    tree = g(['write-tree']);
  }
  if (how === 'drop') tree = git(p.clone, 'rev-parse', `${main}^{tree}`).trim(); // a bad rebase that lost the crew member's file
  const sha = git(p.clone, 'commit-tree', tree, '-p', main, '-m', 'rebased').trim();
  git(p.clone, 'push', '-q', '-f', 'origin', `${sha}:refs/heads/${BRANCH}`);
  return sha;
}
