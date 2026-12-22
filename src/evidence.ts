import { readFileSync } from 'node:fs';
import { secretContents } from './git.ts';
import { briefFile, mutateTask, requireTask, type Task } from './tasks.ts';

export interface Verification {
  head: string;
  risk: 'low' | 'normal' | 'high' | 'irreversible';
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
  if (!['low','normal','high','irreversible'].includes(report.risk)) throw new Error('Invalid verification risk.');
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
  const spec = readFileSync(briefFile(id,env),'utf8').split(/^## mate spec\s*$/m).at(-1)!;
  for (const match of spec.matchAll(/^\s*[-*] \[[ xX]\] (.+)$/gm)) {
    if (!names.has(match[1]!.trim())) throw new Error('Verification missing criterion from the task brief.');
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
  if (secretContents([{path:'verification',text:JSON.stringify(report)}]).length) throw new Error('Remove secrets from verification.');
  mutateTask(id, t => {
    if (!t.mode || t.merge) throw new Error('Verification requires an unmerged build.');
    validate(report, t.prHead ?? t.localDoneHead ?? '', id, env);
    return {verification: report};
  }, env);
  assertPassing(report);
  return report.criteria.length;
}

export function assertEvidence(t: Task, head: string, env: NodeJS.ProcessEnv, approved = false) {
  const current = requireTask(t.id, env);
  if ((current.prHead ?? current.localDoneHead) !== head) throw new Error('Accepted revision changed. Verify the latest build.');
  const report = current.verification;
  if (!report) throw new Error('Missing verification. Run mate verify ' + t.id + ' with evidence JSON on stdin.');
  validate(report,head,t.id,env);
  assertPassing(report);
  if (!approved && (report.risk === 'high' || report.risk === 'irreversible')) throw new Error('High-impact work needs explicit approval for this revision.');
}
