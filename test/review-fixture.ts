import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { briefFile, mutateTask, type Task, requireTask, saveTask } from '../src/tasks.ts';

export function reviewed(env: NodeJS.ProcessEnv, id: string, seedReview = true) {
  const t = requireTask(id, env);
  const head = t.prHead ?? t.localDoneHead;
  if (!head) throw new Error('fixture needs an accepted build');
  // Under the task's lock: the tab of a build that just reported may still be writing its record.
  mutateTask(id, () => ({ verification: { head, risk: 'normal', criteria: [{ criterion: 'output', expected: 'ok', observed: 'ok', evidence: 'npm test', status: 'pass' }] } }), env);
  if (seedReview) saveTask({ ...t, id: id + '-review', createdAt: new Date().toISOString(), reviewOf: id, role: 'reviewer', mode: undefined, status: 'closed', reviewHead: head, reviewVerdict: 'pass', summary: 'PASS - verified output' }, env);
}

export function acceptedHead(env: NodeJS.ProcessEnv, id: string): string {
  const t = requireTask(id, env);
  return t.prHead ?? t.localDoneHead ?? '';
}

export function reviewedLocal(t: Task, env: NodeJS.ProcessEnv, seedReview = true): Task {
  const brief = briefFile(t.id, env);
  mkdirSync(dirname(brief), { recursive: true });
  writeFileSync(brief, 'Check output');
  const now = new Date().toISOString();
  saveTask({ ...t, title: t.title ?? t.id, agent: t.agent ?? 'fake', cwd: t.cwd ?? t.repo ?? '.', worktree: t.worktree ?? null, baseSha: t.baseSha ?? null, status: t.status ?? 'done', runs: t.runs ?? 1, followUps: t.followUps ?? [], seen: t.seen ?? true, createdAt: now, updatedAt: now }, env);
  reviewed(env, t.id, seedReview);
  return t;
}
