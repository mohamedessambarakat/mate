import { readFileSync } from 'node:fs';
import { acceptanceCriteria, BUILD_RISKS, type BuildRisk } from './delivery.ts';
import { quotedCredentials, secretContents } from './git.ts';
import { projectApprovals } from './preapproval.ts';
import { briefFile, mutateTask, requireTask, targetHead, type Task } from './tasks.ts';

export interface Verification {
  head: string;
  risk: BuildRisk;
  criteria: {
    criterion: string;
    expected: string;
    observed: string;
    evidence: string;
    status: 'pass' | 'fail' | 'blocked';
  }[];
}

function validate(report: Verification, head: string, id: string, env: NodeJS.ProcessEnv) {
  if (!head || report?.head !== head) throw new Error('Evidence must match the accepted revision.');
  if (!BUILD_RISKS.includes(report.risk)) throw new Error('Invalid verification risk.');
  if (!Array.isArray(report.criteria) || !report.criteria.length) throw new Error('Verification needs at least one criterion.');
  if (Object.keys(report).length !== 3) throw new Error('Unexpected report fields.');
  const names = new Set<string>();
  for (const row of report.criteria) {
    for (const key of ['criterion','expected','observed','evidence'] as const) {
      if (typeof row?.[key] !== 'string' || !row[key].trim()) throw new Error('Missing verification field: ' + key);
    }
    if (!['pass','fail','blocked'].includes(row.status)) throw new Error('Invalid verification status.');
    if (Object.keys(row).length !== 5) throw new Error('Unexpected criterion fields.');
    const name = row.criterion.trim();
    if (names.has(name)) throw new Error('Verification has a duplicate criterion.');
    names.add(name);
  }
  for (const criterion of acceptanceCriteria(readFileSync(briefFile(id, env), 'utf8'), true)) {
    if (!names.has(criterion)) throw new Error('Verification missing criterion from the task brief.');
  }
}

function assertPassing(report: Verification) {
  const failed = report.criteria.find(row => row.status !== 'pass');
  if (failed) throw new Error('Verification ' + failed.status + '. Resolve and resubmit before merging.');
}

export function recordEvidence(id: string, raw: string, env: NodeJS.ProcessEnv) {
  if (Buffer.byteLength(raw) > 65536) throw new Error('Evidence exceeds 64 KiB. Use short references.');
  let report: Verification;
  try { report = JSON.parse(raw); } catch { throw new Error('Expected verification JSON on stdin.'); }
  // Without JSON's escapes, so a quoted value reads as it was written.
  const added = [{ path: 'verification', text: JSON.stringify(report).replaceAll('\\"', '"') }];
  if (secretContents(added).length || quotedCredentials(added).length) throw new Error('Remove secrets from verification.');
  mutateTask(id, t => {
    if (!t.mode || t.merge) throw new Error('Verification requires an unmerged build.');
    validate(report, targetHead(t) ?? '', id, env);
    if (t.riskRouted && t.verification && BUILD_RISKS.indexOf(report.risk) < BUILD_RISKS.indexOf(t.verification.risk)) {
      throw new Error('Risk already recorded for this build cannot be lowered. Redispatch with the validated scope.');
    }
    return { verification: report, timings: { ...t.timings, verification: new Date().toISOString() } };
  }, env);
  assertPassing(report);
  return report.criteria.length;
}

/** `same` says whether evidence recorded at another commit is about the same change (carry.ts). */
export function assertEvidence(t: Task, head: string, env: NodeJS.ProcessEnv, approved = false, same: (from: string, to: string) => boolean = () => false) {
  const current = requireTask(t.id, env);
  if ((current.prHead ?? current.localDoneHead) !== head) throw new Error('Accepted revision changed. Verify the latest build.');
  const report = current.verification;
  if (!report) throw new Error('Missing verification. Run mate verify ' + t.id + ' with evidence JSON on stdin.');
  validate(report, same(report.head, head) ? report.head : head, t.id, env);
  assertPassing(report);
  const irreversible = report.risk === 'irreversible' || current.risk === 'irreversible';
  const highImpact = irreversible || report.risk === 'high' || current.risk === 'high';
  if (current.riskRouted && highImpact) throw new Error('Verification identified high-impact work. Redispatch as a no-mistakes build and review its accepted revision.');
  // A pre-approval covers high risk only: work that cannot be undone is approved one revision at a time.
  if (!approved && highImpact && (irreversible || !projectApprovals(t.project, env).includes('high-risk'))) throw new Error('High-impact work needs explicit approval for this revision.');
}
