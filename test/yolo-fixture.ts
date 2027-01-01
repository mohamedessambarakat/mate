/** Shared by the yolo self-merge tests, which are split over files so the test runner can run them side by side. */
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { codeRoot } from '../src/paths.ts';
import { getTask, requireTask, saveTask } from '../src/tasks.ts';
import { cli, ghCalls, git, idFrom, waitFor } from './helpers.ts';
import { prProject, BRIEF, BRANCH, openPr } from './safety-fixture.ts';

export const fakeNm = join(codeRoot, 'test', 'fake-no-mistakes.mjs');
export const NM = BRIEF.replace('write the member output file', 'write the member output file MODE:nmship');
export const URL = 'https://github.com/example/repo/pull/7';
export const RUN = `${BRANCH}|${URL}`;

/** A yolo no-mistakes project with an accepted done. Merges run with `run` (the fake's environment) on top of it. */
export async function ready(mode = 'no-mistakes', productionKnown = true) {
  const p = prProject({ MATE_NO_MISTAKES: fakeNm, FAKE_NM_STATE: 'up' }, mode, productionKnown);
  writeFileSync(p.prFile, JSON.stringify({ ...JSON.parse(openPr('x')), headRefOid: undefined }));
  const id = idFrom(cli(p.env, ['spawn', '--project', 'repo'], mode === 'no-mistakes' ? NM : BRIEF).out);
  const t = await waitFor(id, p.env, ['done', 'blocked', 'failed']);
  assert.equal(t.status, 'done', t.summary);
  return { p, id, head: git(p.bare, 'rev-parse', BRANCH).trim() };
}
export const merge = (p: { env: NodeJS.ProcessEnv }, id: string, more: NodeJS.ProcessEnv, ...args: string[]) => cli({ ...p.env, ...more }, ['merge', id, ...args]);
export const REFUSED = /refusing a yolo self-merge of .*: .*Ask the user; only with an explicit pipeline waiver run `mate merge .* --approved --expected-head <sha> --waive-pipeline`\. Nothing was merged\./s;
export const nothingMerged = (p: { env: NodeJS.ProcessEnv; dir: string }, id: string) => {
  assert.equal(getTask(id, p.env)?.merge, undefined, 'nothing was recorded');
  assert.equal(ghCalls(join(p.dir, 'gh.log')).find((c) => c.args[1] === 'merge'), undefined, 'gh pr merge never ran');
};
export const files = (...names: string[]) => ({ FAKE_GH_PR_FILES: names.map((filename) => JSON.stringify({ filename, status: 'modified' })).join('\n') });
type Ready = Awaited<ReturnType<typeof ready>>['p'];
export const configure = (p: Ready, ...flags: string[]) => {
  const r = cli(p.env, ['add', p.source, '--name', 'repo', ...flags]);
  assert.equal(r.code, 0, r.err);
  return r.out;
};
export const setRisk = (p: Ready, id: string, risk: 'high' | 'irreversible') => {
  const t = requireTask(id, p.env);
  saveTask({ ...t, verification: { ...t.verification!, risk } }, p.env);
};
