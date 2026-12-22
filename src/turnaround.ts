import { validProjectName } from './config.ts';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { readJson, withLock, writeJsonAtomic } from './fsx.ts';
import { lockPath, stateDir } from './paths.ts';
import { listTasks, mutateTask, type Task } from './tasks.ts';

interface UserWait { started: string; ended?: string }
interface RequestTiming {
  started: string;
  briefing?: string;
  routine: boolean;
  task?: string;
  waits: UserWait[];
}

export const INCIDENTS = ['reopened', 'rollback', 'user-fix'] as const;
type Incident = typeof INCIDENTS[number];
type Outcome = 'clean' | 'unknown' | Incident;

export interface PostMergeTiming {
  assessment: Outcome;
  incidents: Incident[];
  at: string;
}

const requestPath = (id: string, env: NodeJS.ProcessEnv): string => {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) throw new Error('Expected a request token from mate timing start.');
  return join(stateDir(env), 'request-timing', id + '.json');
};
const now = (): string => new Date().toISOString();
const time = (value?: string): number => Date.parse(value ?? '');
export const seconds = (ms: number): string => (ms / 1000).toFixed(1) + 's';

export function readRequest(id: string, env: NodeJS.ProcessEnv): RequestTiming | null {
  return readJson<RequestTiming | null>(requestPath(id, env), null);
}

export function startRequest(routine: boolean, env: NodeJS.ProcessEnv, deferBrief = false): string {
  const id = randomUUID();
  const started = now();
  writeJsonAtomic(requestPath(id, env), { started, ...(!deferBrief ? { briefing: started } : {}), routine, waits: [] } satisfies RequestTiming);
  return id;
}

export function linkRequest(id: string, task: string, env: NodeJS.ProcessEnv): void {
  const file = requestPath(id, env);
  withLock(lockPath('request-timing-' + id, env), () => {
    const request = readRequest(id, env);
    if (!request || (request.task && request.task !== task)) throw new Error('Request token is unavailable.');
    writeJsonAtomic(file, { ...request, task });
  });
}

export function markRequest(id: string, action: 'brief' | 'wait' | 'resume', env: NodeJS.ProcessEnv): string {
  const file = requestPath(id, env);
  return withLock(lockPath('request-timing-' + id, env), () => {
    const request = readRequest(id, env);
    if (!request) throw new Error('No timing record for that request.');
    const at = now();
    const last = request.waits.at(-1);
    if (time(at) < time(last?.ended ?? last?.started ?? request.started)) throw new Error('Clock moved backwards since the last timing record.');
    if (action === 'brief') {
      if (request.briefing) return 'Briefing start already recorded.';
      request.briefing = at;
    } else if (action === 'wait') {
      if (last && !last.ended) return 'User wait is already open.';
      request.waits.push({ started: at });
    } else {
      if (!last || last.ended) return 'No user wait is open.';
      last.ended = at;
    }
    writeJsonAtomic(file, request);
    return { brief: 'Briefing start recorded.', wait: 'User wait started.', resume: 'User wait ended.' }[action];
  });
}

export function recordOutcome(id: string, value: string, env: NodeJS.ProcessEnv): string {
  if (!['clean', 'unknown', ...INCIDENTS].includes(value)) throw new Error('Outcome must be clean, unknown, reopened, rollback or user-fix.');
  const assessment = value as Outcome;
  mutateTask(id, t => {
    if (!t.merge) throw new Error('Post-merge outcomes require a recorded merge.');
    const incidents = t.timings?.postMerge?.incidents ?? [];
    if (assessment === 'clean' && incidents.length) throw new Error('Confirmed incidents already exist for this merge.');
    const recorded = assessment === 'clean' || assessment === 'unknown' ? incidents : [...new Set([...incidents, assessment])];
    return { updatedAt: t.updatedAt, timings: { ...t.timings, postMerge: { assessment, incidents: recorded, at: now() } } };
  }, env);
  return 'Post-merge outcome recorded.';
}

/** Count only fully confirmed portions of waits. Open waits make the adjusted total unknown. */
export function requestDuration(task: Task, request: RequestTiming): { total?: number; waiting: number; open: boolean; waits: number } {
  const start = time(request.started), merged = time(task.merge?.at);
  const total = Number.isFinite(start) && merged >= start ? merged - start : undefined;
  let waiting = 0, open = false, waits = 0;
  for (const wait of request.waits) {
    const from = time(wait.started), to = time(wait.ended);
    if (from >= merged) continue;
    waits++;
    if (!Number.isFinite(to) || to < from) open = true;
    else waiting += Math.max(0, Math.min(to, Number.isFinite(merged) ? merged : Infinity) - Math.max(from, start));
  }
  return { total, waiting, open, waits };
}

export function recordedReverts(project: string, env: NodeJS.ProcessEnv): string[] {
  if (!validProjectName(project)) return [];
  return readJson<{ reverts?: string[] }>(join(stateDir(env), 'health', project + '.json'), {}).reverts ?? [];
}

export function routineBaseline(env: NodeJS.ProcessEnv): string {
  const tasks = listTasks(env);
  const builds = tasks.filter(t => t.mode && !t.reviewOf && t.kind !== 'survey');
  const seen = new Set<string>();
  const sample: { task: Task; request: RequestTiming }[] = [];
  for (const task of builds.toReversed()) {
    if (sample.length === 10) break;
    if (!task.requestTiming || seen.has(task.requestTiming) || task.risk === 'high' || task.risk === 'irreversible') continue;
    const request = readRequest(task.requestTiming, env);
    if (request?.routine) {
      seen.add(task.requestTiming);
      sample.push({ task, request });
    }
  }
  const duration = sample.map(({ task, request }) => requestDuration(task, request));
  const totals = duration.flatMap(d => d.total === undefined ? [] : [d.total]);
  const net = duration.flatMap(d => d.total === undefined || d.open ? [] : [d.total - d.waiting]);
  const pct = (values: number[]): string => {
    const under = values.filter(ms => ms < 15 * 60_000).length;
    return values.length ? `${under}/${values.length} (${(100 * under / values.length).toFixed(1)}%)` : 'unknown (no measured merges)';
  };
  const health = new Map<string, string[]>();
  const merged = sample.filter(({ task }) => task.merge);
  const outcomes = merged.map(({ task }) => {
    let reverts = health.get(task.project);
    if (!reverts) {
      reverts = recordedReverts(task.project, env);
      health.set(task.project, reverts);
    }
    const report = task.timings?.postMerge;
    const incidents = new Set(report?.incidents);
    if (reverts.includes(task.id)) incidents.add('rollback');
    return { incidents, clean: report?.assessment === 'clean' && !incidents.size };
  });
  const controls = sample.reduce((total, { task }) => total + (task.timings?.interruptions ?? 0), 0);
  const corrections = sample.reduce((total, { task }) => total + (task.timings?.corrections?.count ?? 0), 0);
  const ids = new Set(sample.map(({ task }) => task.id));
  const failedReviews = tasks.filter(t => t.reviewOf && ids.has(t.reviewOf) && t.reviewVerdict === 'fail').length;
  return [
    `Routine baseline: latest ${sample.length}/10 explicitly marked routine builds in local task records`,
    `Request to recorded merge under 15 minutes: ${pct(totals)}`,
    `Excluding confirmed user waits: ${pct(net)}`,
    `Confirmed under 15 minutes across the whole cohort: ${totals.filter(ms => ms < 15 * 60_000).length}/${sample.length} (includes tasks still awaiting a measurement)`,
    `Unmerged: ${sample.length - merged.length}; merged without measurable request duration: ${merged.length - totals.length}; merged with unresolved user waits: ${duration.filter(d => d.total !== undefined && d.open).length}`,
    `Observed interruptions: ${controls} control interrupts, ${duration.reduce((n, d) => n + d.waits, 0)} user waits`,
    `Observed rework signals: ${corrections} tagged correction sends, ${failedReviews} failed reviews (may overlap)`,
    `Post-merge across ${merged.length} merged builds: ${outcomes.filter(o => o.clean).length} confirmed clean, ${outcomes.filter(o => !o.clean && !o.incidents.size).length} unknown`,
    ...INCIDENTS.map(incident => `  ${incident}: ${outcomes.filter(o => o.incidents.has(incident)).length} confirmed of ${merged.length} merged`),
  ].join('\n');
}
