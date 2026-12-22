import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { briefFile, type Task, requireTask, saveTask } from '../src/tasks.ts';

export function reviewed(env: NodeJS.ProcessEnv, id: string, seedReview = true) {
  const t = requireTask(id, env);
  const head = t.prHead ?? t.localDoneHead;
  if (!head) throw new Error('fixture needs an accepted build');
  saveTask({ ...t, verification: { head, risk: 'normal', criteria: [{ criterion: 'output', expected: 'ok', observed: 'ok', evidence: 'npm test', status: 'pass' }] } }, env);
  if (seedReview) saveTask({ ...t, id: id + '-review', createdAt: new Date().toISOString(), reviewOf: id, role: 'reviewer', mode: undefined, status: 'closed', reviewHead: head, reviewVerdict: 'internal', summary: 'PASS - INTERNAL - verified output' }, env);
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
  saveTask({ ...t, createdAt: now, updatedAt: now }, env);
  reviewed(env, t.id, seedReview);
  return t;
}
