import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { enterAway, leaveAway } from '../src/away.ts';
import { loadProjects, validateProjects } from '../src/config.ts';
import { assertEvidence } from '../src/evidence.ts';
import { PRE_APPROVAL_KINDS, riskyRefusal } from '../src/risky.ts';
import { prWatch } from '../src/merge.ts';
import { getTask, requireTask, saveTask } from '../src/tasks.ts';
import { cleanup, cli, makeHome, makeRepo, git } from './helpers.ts';
import { reviewed, reviewedLocal } from './review-fixture.ts';
import { openPr } from './safety-fixture.ts';
import { merge, nothingMerged, ready, RUN } from './yolo-fixture.ts';

const files = (...names: string[]) => ({ FAKE_GH_PR_FILES: names.map((filename) => JSON.stringify({ filename, status: 'modified' })).join('\n') });
const EVERYTHING = [...PRE_APPROVAL_KINDS.flatMap((k) => ['--pre-approve', k]), '--merge-deploys'];
type P = Awaited<ReturnType<typeof ready>>['p'];
const configure = (p: P, ...flags: string[]) => {
  const r = cli(p.env, ['add', p.source, '--name', 'repo', ...flags]);
  assert.equal(r.code, 0, r.err);
  return r.out;
};
const setRisk = (p: P, id: string, risk: 'high' | 'irreversible') => {
  const t = requireTask(id, p.env);
  saveTask({ ...t, verification: { ...t.verification!, risk } }, p.env);
};

describe('choosing what may merge without asking', () => {
  it('is off by default, set and cleared by mate add, shown by add and projects, and refuses what makes no sense', () => {
    const { dir, env } = makeHome();
    try {
      const repo = makeRepo(join(dir, 'r'));
      const add = (...flags: string[]) => cli(env, ['add', repo, '--name', 'r', '--mode', 'local-only', ...flags]);
      const first = add();
      assert.equal(first.code, 0, first.err);
      assert.deepEqual([loadProjects(env)[0]?.preApproved, loadProjects(env)[0]?.mergeDeploys], [undefined, undefined]);
      assert.match(first.out, /asks you before merging: dependencies, ci, hooks, deploy-files, high-risk\nproduction: not stated/);
      assert.match(add('--pre-approve', 'everything').err, /is not one of dependencies, ci, hooks, deploy-files, high-risk, production/);
      assert.match(add('--pre-approve', 'production').err, /add --merge-deploys/);
      assert.match(add('--merge-deploys', '--no-merge-deploys').err, /contradict/);
      assert.match(add('--merge-deploys').out, /production: a merge deploys, so mate asks you before every merge/);
      const set = add('--pre-approve', 'production', '--pre-approve', 'dependencies');
      assert.match(set.out, /pre-approved\): dependencies: dependency manifests and lockfiles\nasks you before merging: ci, hooks, deploy-files, high-risk\nproduction: a merge deploys, and mate merges without asking \(pre-approved\)/);
      assert.match(cli(env, ['projects']).out, /pre-approved\): dependencies: [\s\S]*production: a merge deploys, and mate merges without asking/);
      add('--notes', 'x');
      assert.deepEqual(loadProjects(env)[0]?.preApproved, ['dependencies', 'production'], 'another change keeps them');
      add('--no-merge-deploys');
      assert.deepEqual([loadProjects(env)[0]?.preApproved, loadProjects(env)[0]?.mergeDeploys], [['dependencies'], false], 'production goes with the statement it rests on');
      assert.match(add('--no-yolo').out, /without effect while yolo is off: dependencies/);
      add('--pre-approve', '');
      assert.equal(loadProjects(env)[0]?.preApproved, undefined);
      const entry = { name: 'x', source: 's' };
      assert.throws(() => validateProjects({ projects: [{ ...entry, preApproved: ['secrets'] }] }), /"preApproved" must be a list of/);
      assert.throws(() => validateProjects({ projects: [{ ...entry, preApproved: ['production'] }] }), /needs "mergeDeploys": true/);
    } finally {
      cleanup(dir);
    }
  });

  it('a crew member cannot change it', () => {
    const { dir, env } = makeHome();
    try {
      const repo = makeRepo(join(dir, 'r'));
      assert.equal(cli(env, ['add', repo, '--name', 'r', '--mode', 'local-only']).code, 0);
      const r = cli({ ...env, MATE_TASK: 'crew-1' }, ['add', repo, '--name', 'r', '--pre-approve', 'dependencies']);
      assert.notEqual(r.code, 0);
      assert.match(r.err, /only mate can add/);
      assert.equal(loadProjects(env)[0]?.preApproved, undefined);
    } finally {
      cleanup(dir);
    }
  });

  it('each kind covers only its own files, and every reason a file is risky must be covered', () => {
    const cases: [string, 'dependencies' | 'ci' | 'hooks' | 'deploy-files'][] = [['package.json', 'dependencies'], ['.github/workflows/ci.yml', 'ci'], ['.husky/pre-commit', 'hooks'], ['Dockerfile', 'deploy-files']];
    for (const [file, own] of cases) {
      for (const kind of PRE_APPROVAL_KINDS) assert.equal(riskyRefusal('pr', 'x', [file], [], [kind]) === null, kind === own, `${file} under ${kind}`);
    }
    assert.match(riskyRefusal('pr', 'x', ['infra/package.json'], [], ['dependencies']) ?? '', /infra\/package\.json \(deploy or infrastructure\)/);
    assert.match(riskyRefusal('pr', 'x', ['core/package.json'], ['core/'], [...PRE_APPROVAL_KINDS]) ?? '', /core\/package\.json \(marked risky for this project\)/, "the user's own risky paths always ask");
  });
});

describe('a merge on a pre-approval', () => {
  it('asks for a dependency change until dependencies are pre-approved, then merges and records which approval it used', async () => {
    const { p, id } = await ready('direct-PR');
    try {
      reviewed(p.env, id);
      const change = files('package.json', 'src/a.ts');
      assert.match(merge(p, id, change).err, /package\.json \(dependencies\)\. Changes like these wait for the user's yes/);
      configure(p, '--pre-approve', 'ci');
      assert.match(merge(p, id, change).err, /package\.json \(dependencies\)/, 'another kind does not cover it');
      nothingMerged(p, id);
      configure(p, '--pre-approve', 'ci', '--pre-approve', 'dependencies');
      const r = merge(p, id, change);
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, /authority: yolo, pre-approved: dependencies\)/);
      assert.match(r.out, /note: nobody said whether merging repo deploys to production/);
      const t = getTask(id, p.env)!;
      assert.deepEqual([t.merge?.authority, t.merge?.preApproved], ['yolo', ['dependencies']], 'only the one it needed');
    } finally {
      cleanup(p.dir);
    }
  });

  it('merging that deploys asks every time unless production is pre-approved, and high risk is a choice of its own', async () => {
    const { p, id, head } = await ready('direct-PR');
    try {
      reviewed(p.env, id);
      configure(p, '--merge-deploys', '--pre-approve', 'dependencies');
      assert.match(merge(p, id, {}).err, /merging repo deploys to production, so it waits for the user's yes/);
      writeFileSync(p.prFile, openPr(head));
      assert.match(prWatch(id, p.env).line, /ready for the user's "merge it"/);
      configure(p, '--pre-approve', 'production');
      setRisk(p, id, 'high');
      assert.match(merge(p, id, {}).err, /High-impact work needs explicit approval/);
      configure(p, '--pre-approve', 'production', '--pre-approve', 'high-risk');
      const r = merge(p, id, {});
      assert.equal(r.code, 0, r.err);
      assert.doesNotMatch(r.out, /nobody said/);
      assert.deepEqual(getTask(id, p.env)?.merge?.preApproved, ['high-risk', 'production']);
    } finally {
      cleanup(p.dir);
    }
  });

  it('a local-only landing uses and records it too', () => {
    const { dir, env } = makeHome();
    try {
      const repo = makeRepo(join(dir, 'r'));
      assert.equal(cli(env, ['add', repo, '--name', 'r', '--mode', 'local-only']).code, 0);
      const clone = loadProjects(env)[0]!.path;
      git(clone, 'checkout', '-q', '-b', 'ci/x');
      writeFileSync(join(clone, 'Dockerfile'), 'FROM scratch\n');
      git(clone, 'add', '-A');
      git(clone, 'commit', '-q', '-m', 'ci: x');
      const head = git(clone, 'rev-parse', 'HEAD').trim();
      git(clone, 'checkout', '-q', 'main');
      const now = new Date().toISOString();
      reviewedLocal({ id: 'x', title: 'x', project: 'r', agent: 'fake', cwd: clone, repo: clone, worktree: null, branch: 'ci/x', baseSha: null, mode: 'local-only', localDoneHead: head, status: 'done', createdAt: now, updatedAt: now, startedAt: now, runs: 1, followUps: [], seen: true }, env);
      assert.match(cli(env, ['merge', 'x']).err, /Dockerfile \(deploy or infrastructure\)/);
      assert.equal(cli(env, ['add', repo, '--name', 'r', '--pre-approve', 'deploy-files']).code, 0);
      const r = cli(env, ['merge', 'x']);
      assert.equal(r.code, 0, r.err);
      assert.deepEqual(getTask('x', env)?.merge?.preApproved, ['deploy-files']);
    } finally {
      cleanup(dir);
    }
  });
});

describe('with everything pre-approved, these still stop', () => {
  it('red, missing or moved checks, no review, no evidence, irreversible work, secrets, waivers, risky paths and risk-routed builds', async () => {
    const { p, id, head } = await ready('direct-PR');
    try {
      configure(p, ...EVERYTHING);
      const stops = (why: RegExp, more: NodeJS.ProcessEnv = {}, ...args: string[]) => {
        const r = merge(p, id, more, ...args);
        assert.notEqual(r.code, 0, String(why));
        assert.match(r.err, why);
        nothingMerged(p, id);
      };
      stops(/Missing or unsuccessful independent review/);
      reviewed(p.env, id);
      const accepted = requireTask(id, p.env);
      saveTask({ ...accepted, verification: undefined }, p.env);
      stops(/Missing verification/);
      saveTask({ ...accepted, verification: { ...accepted.verification!, criteria: accepted.verification!.criteria.map((c) => ({ ...c, status: 'fail' as const })) } }, p.env);
      stops(/Verification fail/);
      saveTask({ ...accepted, verification: { ...accepted.verification!, risk: 'irreversible' } }, p.env);
      stops(/High-impact work needs explicit approval/);
      saveTask({ ...accepted, risk: 'irreversible' }, p.env);
      stops(/High-impact work needs explicit approval/);
      // The risk-routed build skipped the pipeline because it was called low or normal: a yes in advance does not give it that review.
      saveTask({ ...accepted, riskRouted: true }, p.env);
      stops(/Redispatch as a no-mistakes build/, files('package.json'));
      saveTask(accepted, p.env);
      stops(/may hold secrets: \.env/, files('.env'));
      stops(/GitHub token/, { FAKE_GH_PR_FILES: JSON.stringify({ filename: 'a.txt', status: 'modified', patch: `@@ -1 +1 @@\n+gh${'p_'}${'a'.repeat(36)}` }) });
      const quoted = { FAKE_GH_PR_FILES: JSON.stringify({ filename: 'a.test.ts', status: 'modified', patch: `@@ -1 +1 @@\n+password: "${['correct', 'horse', 'battery'].join('-')}"` }) };
      stops(/quoted value in a\.test\.ts/, quoted);
      stops(/quoted value in a\.test\.ts/, quoted, '--approved', '--expected-head', head);
      stops(/possible secret, needs a current, explicit instruction/, quoted, '--not-a-secret', 'a.test.ts');
      stops(/Waiving a check/, {}, '--allow-red', 'test');
      const check = (conclusion: string) => ({ statusCheckRollup: [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion, startedAt: '2026-11-22T10:00:00Z' }] });
      writeFileSync(p.prFile, openPr(head, check('FAILURE')));
      stops(/check 'test' is not green/);
      writeFileSync(p.prFile, openPr(head, { statusCheckRollup: [] }));
      stops(/no checks have reported/);
      writeFileSync(p.prFile, openPr(head));
      configure(p, '--risky-path', 'core/');
      stops(/core\/package\.json \(marked risky for this project\)/, files('core/package.json'));
      const cleared = merge(p, id, quoted, '--approved', '--expected-head', head, '--not-a-secret', 'a.test.ts');
      assert.equal(cleared.code, 0, cleared.err);
      assert.deepEqual([getTask(id, p.env)?.merge?.authority, getTask(id, p.env)?.merge?.preApproved], ['user', undefined]);
    } finally {
      cleanup(p.dir);
    }
  });

  it('a pre-approval does not count while the user is away, but green routine work still merges', async () => {
    const { p, id } = await ready('direct-PR');
    try {
      reviewed(p.env, id);
      configure(p, ...EVERYTHING);
      enterAway('afk', null, {}, p.env);
      assert.match(merge(p, id, {}).err, /deploys to production \(pre-approved, but the user is away\)/);
      configure(p, '--no-merge-deploys');
      assert.match(merge(p, id, files('package.json')).err, /package\.json \(dependencies\)/);
      setRisk(p, id, 'high');
      assert.throws(() => assertEvidence(requireTask(id, p.env), requireTask(id, p.env).prHead!, p.env), /explicit approval/);
      nothingMerged(p, id);
      reviewed(p.env, id, false);
      const r = merge(p, id, files('src/a.ts'));
      assert.equal(r.code, 0, r.err);
      assert.equal(getTask(id, p.env)?.merge?.preApproved, undefined);
      leaveAway(p.env);
    } finally {
      cleanup(p.dir);
    }
  });

  it('a no-mistakes build without a passed pipeline, and any merge with yolo off', async () => {
    const { p, id } = await ready();
    try {
      reviewed(p.env, id);
      configure(p, ...EVERYTHING);
      assert.match(merge(p, id, {}).err, /does not show a passed review/);
      configure(p, '--no-yolo');
      assert.match(merge(p, id, { FAKE_NM_RUN: RUN }).err, /merges only when the user says "merge it"/);
      nothingMerged(p, id);
    } finally {
      cleanup(p.dir);
    }
  });
});
