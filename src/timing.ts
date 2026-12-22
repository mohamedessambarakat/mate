import { listTasks, mutateTask, requireTask, type Task } from './tasks.ts';

export interface TaskTimings {
  firstLaunch?: string;
  firstDone?: string;
  done?: string;
  pr?: string;
  validation?: string;
  verification?: string;
  corrections?: { count: number; first: string; latest: string };
  checks?: { head: string; at: string };
}

export function recordGreenChecks(task: Task, head: string, env: NodeJS.ProcessEnv): Task {
  if (!head || task.prHead !== head || task.timings?.checks?.head === head) return task;
  return mutateTask(task.id, t => t.prHead !== head || t.timings?.checks?.head === head
    ? null
    : { updatedAt: t.updatedAt, timings: { ...t.timings, checks: { head, at: new Date().toISOString() } } }, env);
}

export function timingText(id: string, env: NodeJS.ProcessEnv): string {
  const task = requireTask(id, env);
  const timing = task.timings;
  const head = task.merge?.head ?? task.prHead ?? task.localDoneHead;
  const rows: { name: string; at: number }[] = [];
  const add = (name: string, when?: string | null) => {
    const at = Date.parse(when ?? '');
    if (Number.isFinite(at)) rows.push({ name, at });
  };
  add('Task created', task.createdAt);
  add('First tab launch recorded', timing?.firstLaunch);
  add('Validation request recorded', timing?.validation);
  if (timing?.corrections) {
    const { count, first, latest } = timing.corrections;
    add(count === 1 ? 'Tagged correction sent' : 'First tagged correction sent', first);
    if (count > 1) add(`Latest tagged correction sent (${count} total)`, latest);
  }
  add('PR recorded', timing?.pr);
  if (timing?.firstDone !== timing?.done) add('First done accepted', timing?.firstDone);
  add('Done accepted (latest recorded)', timing?.done);
  if (task.verification?.head === head) add('Verification evidence submitted', timing?.verification);
  if (timing?.checks?.head === head) add('Green CI first observed for this revision', timing?.checks?.at);
  if (head) {
    for (const review of listTasks(env).filter(r => r.reviewOf === id && r.reviewHead === head)) {
      add(`Review ${review.id} created`, review.createdAt);
      add(`Review ${review.id} done accepted`, review.timings?.done);
    }
  }
  add('Merge recorded', task.merge?.at);
  const created = Date.parse(task.createdAt);
  const timeline = rows.sort((a, b) => a.at - b.at).map(({ name, at }) => {
    const elapsed = Number.isFinite(created) && at >= created ? `  +${Math.floor((at - created) / 1000)}s` : '';
    return `${new Date(at).toISOString()}${elapsed}  ${name}`;
  });
  return [`Timing for ${id} (local observations, elapsed since task creation)`, ...timeline,
    'Milestones can overlap. Missing observations are omitted.'].join('\n');
}
