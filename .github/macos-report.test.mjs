import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import { report, TITLE } from './macos-report.mjs';

const at = { repo: 'example/repo', sha: 'a'.repeat(40), runUrl: 'https://github.com/example/repo/actions/runs/1' };

/** A GitHub that holds issues, so a run sees what the runs before it did. */
function fakeGitHub(issues = []) {
  const calls = [];
  const gh = (args) => {
    calls.push(args.slice(0, 2).join(' '));
    if (args[0] === 'api') {
      assert.ok(args.includes('creator=github-actions[bot]') && args.includes('state=open'));
      return JSON.stringify(issues.filter((i) => i.open));
    }
    if (args[1] === 'create') issues.push({ number: issues.length + 1, title: args[args.indexOf('--title') + 1], open: true });
    if (args[1] === 'close') issues.find((i) => String(i.number) === args[2]).open = false;
    return '';
  };
  return { gh, calls, issues };
}

it('opens one issue on a failure, updates it on the next, and closes it when macOS passes', () => {
  const { gh, calls, issues } = fakeGitHub([{ number: 1, title: 'Another issue', open: true }]);
  const run = (result) => report({ ...at, result }, gh);
  run('success');
  assert.deepEqual(calls.splice(0), ['api --method'], 'nothing to close');
  run('failure');
  run('failure');
  assert.deepEqual(calls.splice(0), ['api --method', 'issue create', 'api --method', 'issue comment']);
  assert.deepEqual(issues.filter((i) => i.title === TITLE).map((i) => i.open), [true], 'one issue');
  run('success');
  assert.deepEqual(issues.map((i) => i.open), [true, false], 'only its own issue is closed');
  run('failure');
  assert.equal(issues.filter((i) => i.title === TITLE && i.open).length, 1, 'a new failure opens a new one');
});

it('says nothing about macOS when no runner took the job or the change needed none', () => {
  for (const result of ['cancelled', 'skipped', '']) {
    const { gh, calls } = fakeGitHub([{ number: 1, title: TITLE, open: true }]);
    assert.match(report({ ...at, result }, gh), /unknown, not a failure/);
    assert.deepEqual(calls, [], result);
  }
});

it('runs on main only, with no more rights than it needs, and holds nothing up', () => {
  const workflow = readFileSync(new URL('./workflows/ci.yml', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const job = (name) => new RegExp(`^  ${name}:\\n((?:(?:    .*)?\\n)+)`, 'm').exec(workflow)?.[1] ?? assert.fail(`no job ${name}`);
  const own = job('macos-report');
  assert.match(own, /if: always\(\) && github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'/);
  assert.match(own, /permissions:\n {6}contents: read\n {6}issues: write\n {4}\S/);
  assert.match(workflow, /^permissions:\n {2}contents: read\n\n/m, 'no other job gets more');
  assert.equal(workflow.match(/: write/g)?.length, 1);
  assert.doesNotMatch(job('required'), /macos/, 'a merge never waits for macOS');
  assert.match(job('macos'), /run: npm test\n(?: {8}#.*\n)* {8}timeout-minutes: \d+/, 'a hang fails the job instead of cancelling it');
  for (const [, ref] of workflow.matchAll(/uses: \S+@(\S+)/g)) assert.match(ref, /^[0-9a-f]{40}$/, 'actions are pinned by commit');
});
