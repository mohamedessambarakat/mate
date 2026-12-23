import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { enterAway } from '../src/away.ts';
import { PRE_APPROVAL_KINDS, type PreApproval } from '../src/risky.ts';
import { getTask } from '../src/tasks.ts';
import { cleanup } from './helpers.ts';
import { reviewed } from './review-fixture.ts';
import { configure, files, merge, nothingMerged, ready, setRisk } from './yolo-fixture.ts';

const CHANGE: Partial<Record<PreApproval, string>> = { dependencies: 'package.json', ci: '.github/workflows/ci.yml', hooks: '.husky/pre-commit', 'deploy-files': 'Dockerfile' };
const WAITS: Record<PreApproval, RegExp> = {
  dependencies: /package\.json \(dependencies\)/, ci: /ci\.yml \(CI\)/, hooks: /pre-commit \(hooks\)/, 'deploy-files': /Dockerfile \(deploy or infrastructure\)/,
  'high-risk': /High-impact work needs explicit approval/, production: /merging repo deploys to production, so it waits for the user's yes/,
};

describe('while the user is away (/afk)', () => {
  for (const kind of PRE_APPROVAL_KINDS) it(`${kind}: waits when only the others are pre-approved, merges when it is, and the record says they were away`, async () => {
    const { p, id } = await ready('direct-PR');
    try {
      reviewed(p.env, id);
      if (kind === 'high-risk') setRisk(p, id, 'high');
      const change = files(CHANGE[kind] ?? 'src/a.ts');
      const deploys = kind === 'production' ? '--merge-deploys' : '--no-merge-deploys';
      const others = PRE_APPROVAL_KINDS.filter((k) => k !== kind && k !== 'production').flatMap((k) => ['--pre-approve', k]);
      enterAway('afk', null, {}, p.env);
      configure(p, deploys, ...others);
      const waits = merge(p, id, change);
      assert.notEqual(waits.code, 0);
      assert.match(waits.err, WAITS[kind]);
      nothingMerged(p, id);
      configure(p, deploys, '--pre-approve', kind);
      const r = merge(p, id, change);
      assert.equal(r.code, 0, r.err);
      assert.ok(r.out.includes(`authority: yolo, pre-approved: ${kind}, while the user was away)`), r.out);
      const record = getTask(id, p.env)?.merge;
      assert.deepEqual([record?.authority, record?.preApproved, record?.whileAway], ['yolo', [kind], true]);
    } finally {
      cleanup(p.dir);
    }
  });
});
