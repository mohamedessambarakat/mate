import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { taskDataDir } from '../src/paths.ts';
import { briefFile, mutateTask, type Task, requireTask, saveTask } from '../src/tasks.ts';

/** A look-only verdict whose screenshot `saveScreenshot` puts in the reviewer's folder. */
export const LOOK = 'PASS - LOOK - opened /cart at 375 and 1280 px, screenshot cart.png';
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
export function saveScreenshot(env: NodeJS.ProcessEnv, review: string, bytes: string | Buffer = PNG, name = 'cart.png'): void {
  mkdirSync(taskDataDir(review, env), { recursive: true });
  writeFileSync(join(taskDataDir(review, env), name), bytes);
}

export function reviewed(env: NodeJS.ProcessEnv, id: string, seedReview = true) {
  const t = requireTask(id, env);
  const head = t.prHead ?? t.localDoneHead;
  if (!head) throw new Error('fixture needs an accepted build');
  // Under the task's lock: the tab of a build that just reported may still be writing its record.
  mutateTask(id, () => ({ verification: { head, risk: 'normal', criteria: [{ criterion: 'output', expected: 'ok', observed: 'ok', evidence: 'npm test', status: 'pass' }] } }), env);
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
