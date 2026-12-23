import { readRequest, requestDuration, seconds, type PostMergeTiming } from './turnaround.ts';
import { listTasks, mutateTask, requireTask, type Task } from './tasks.ts';

export interface TaskTimings {
  interruptions?: number;
  postMerge?: PostMergeTiming;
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
  const request = task.requestTiming ? readRequest(task.requestTiming, env) : null;
  const head = task.merge?.head ?? task.prHead ?? task.localDoneHead;
  const rows: { name: string; at: number }[] = [];
  const add = (name: string, when?: string | null) => {
    const at = Date.parse(when ?? '');
    if (Number.isFinite(at)) rows.push({ name, at });
  };
  add('Request start recorded', request?.started);
  add('Briefing started', request?.briefing);
  if (request) {
    for (const wait of request.waits) {
      add('Confirmed user wait started', wait.started);
      add('Confirmed user wait ended', wait.ended);
    }
  }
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
  if (task.verification) add('Verification evidence submitted', timing?.verification);
  if (timing?.checks?.head === head) add('Green CI first observed for this revision', timing?.checks?.at);
  // Reviews of earlier commits count too: they ran beside the pipeline, and may cover the final one.
  for (const review of listTasks(env).filter(r => r.reviewOf === id && r.reviewHead)) {
    add(`Review ${review.id} created`, review.createdAt);
    add(`Review ${review.id} done accepted`, review.timings?.done);
  }
  add('Merge recorded', task.merge?.at);
  const created = Date.parse(request?.started ?? task.createdAt);
  const timeline = rows.sort((a, b) => a.at - b.at).map(({ name, at }) => {
    const elapsed = Number.isFinite(created) && at >= created ? `  +${Math.floor((at - created) / 1000)}s` : '';
    return `${new Date(at).toISOString()}${elapsed}  ${name}`;
  });
  const duration = request && requestDuration(task, request);
  const summary = !duration ? 'Request start unknown.' : duration.total === undefined ? 'Request-to-merge duration unknown.' :
    `Request to recorded merge: ${seconds(duration.total)}. Excluding confirmed user waits: ${duration.open ? 'unknown (open user wait)' : seconds(duration.total - duration.waiting)}.`;
  const outcome = timing?.postMerge;
  const recorded = outcome?.incidents.length ? outcome.incidents.join(', ') : outcome?.assessment ?? 'unknown';
  return [`Timing for ${id} (local observations, elapsed since ${request ? 'recorded request start' : 'task creation'})`, ...timeline,
    summary, ...(duration ? [`Confirmed user wait time: ${seconds(duration.waiting)}${duration.open ? ' (completed waits only)' : ''}.`] : []),
    ...(task.merge ? [`Recorded post-merge outcome: ${recorded}.`] : []),
    'Milestones can overlap. Missing observations are omitted.'].join('\n');
}
