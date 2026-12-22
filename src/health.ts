import { occurrences } from './corrections.ts';
import { latencies, possibleRepeats, readHistory, SLOWDOWN_LIMIT, timeSpent } from './insights.ts';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { addItem, backlogActive, findItem } from './backlog.ts';
import { findProject, loadProjects, type Project } from './config.ts';
import { readJson, withLock, writeJsonAtomic } from './fsx.ts';
import { lockPath, stateDir } from './paths.ts';
import { spawnMember } from './squad.ts';
import { reportPath } from './survey.ts';
import { listTasks, mutateTask, type Task } from './tasks.ts';

interface Health {
  corrections: { slug: string; count: number; check?: string }[];
  escaped: number;
  reverts: string[];
}

const releaseTitle = 'Release verification';
const releaseBrief = [
  'Verify this revision locally using synthetic data only. No external writes, real accounts, paid calls or deploys.',
  'Use docs/FEATURE-MAP.md and the project verification commands. Exercise each feature as a first-time user and try failure cases.',
  'Include the commit, expected and observed outcomes, sanitized evidence, and every blocked or skipped flow.',
  'For each reproduced defect include one standalone line CONFIRMED <lowercase-hyphen-slug> followed by reproduction steps and evidence.',
  'Report one line COVERAGE <passed>/<total> for mapped features including blocked features in total.',
  'Where comparable baseline measurements exist, report lines LATENCY <slug> <baseline-ms> <current-ms> with positive integer times.',
].join('\n');

function slug(value?: string): string {
  if (!value || !/^[a-z][a-z0-9-]{0,63}$/.test(value)) throw new Error('Use a short technical identifier with lowercase letters, digits and hyphens.');
  return value;
}

function report(task: Task, env: NodeJS.ProcessEnv): string {
  return readFileSync(reportPath(task.id, env), 'utf8').replaceAll('\r\n', '\n');
}

/** What git history says about merged work, or why it could not be read: the rest of the report does not depend on it. */
function traced(project: Project, tasks: Task[], env: NodeJS.ProcessEnv): { reverts: string[]; lines: string[] } {
  try {
    const { reverts, origins, missing } = readHistory(project.path, tasks, project.mode === 'local-only', env);
    return { reverts, lines: origins.map((o) => `Fix ${o.fix} mostly changed lines from ${o.from}`).concat(missing ? [`Where bugs came in was not read: ${missing}`] : []) };
  } catch (err) {
    return { reverts: [], lines: [`Git history not read, so reverts may be missing: ${(err as Error).message}`] };
  }
}

function summary(project: Project, tasks: Task[], records: Health, releases: Task[], env: NodeJS.ProcessEnv): string {
  const git = traced(project, tasks, env);
  const reverts = [...new Set([...records.reverts, ...git.reverts])];
  const spent = timeSpent(tasks, env);
  const landed = tasks.filter(t => t.merge);
  const verified = landed.filter(t => t.verification && t.verification.head === t.merge?.head && t.verification.criteria.length && t.verification.criteria.every(c => c.status === 'pass'));
  const repeated = [...occurrences(tasks)].filter(([,ids]) => ids.size > 1);
  const lines = [
    'Local task history',
    'Merged ' + landed.length + ', with passing evidence ' + verified.length,
    'Reverts ' + reverts.length + (landed.length ? ' (' + (100 * reverts.length / landed.length).toFixed(1) + '%)' : '') + (reverts.length ? ': ' + reverts.join(', ') : ''),
    ...git.lines,
    'Escaped regressions ' + records.escaped,
    'Reviews ' + tasks.filter(t => t.reviewOf).length + ', failed ' + tasks.filter(t => t.reviewOf && t.reviewVerdict === 'fail').length,
    ...repeated.map(([key,ids]) => 'Across builds ' + key + ' x' + ids.size),
    'Repeated corrections ' + new Set([...repeated.map(([key]) => key), ...records.corrections.filter(c => c.count > 1).map(c => c.slug)]).size,
    ...records.corrections.map(c => c.slug + ' x' + c.count + ' ' + (c.check ?? 'pending')),
    ...possibleRepeats(tasks, env).map(r => `Possible repeat in ${r.builds.join(' and ')} (shared: ${r.shared.join(', ')}). If it is one: mate health ${project.name} tag ${r.tag ?? '<slug>'} ${r.builds.join(' ')}`),
    ...(spent.building + spent.checking > 0 ? [`Hours to the last report, waiting included: building ${spent.building.toFixed(1)}, checking ${spent.checking.toFixed(1)} (${(100 * spent.checking / (spent.building + spent.checking)).toFixed(0)}%)`] : []),
  ];
  const latest = releases.sort((a,b) => b.createdAt.localeCompare(a.createdAt))[0];
  if (latest) {
    lines.push('Release survey ' + latest.id + ' at ' + latest.baseSha);
    let text = '';
    try {
      text = report(latest, env);
    } catch {
      lines.push('Its report is missing');
    }
    const coverage = /^COVERAGE (\d+)\/(\d+)$/m.exec(text);
    lines.push(coverage && Number(coverage[2]) > 0 && Number(coverage[1]) <= Number(coverage[2]) ? coverage[0] : 'Coverage unknown');
    const limit = project.slowdownLimit ?? SLOWDOWN_LIMIT;
    for (const l of latencies(text, limit)) {
      lines.push(l.name + ' latency change ' + l.percent.toFixed(1) + '%' + (l.slow ? ` - over the ${limit}% limit: mate health ${project.name} repair ${latest.id} ${l.name}` : ''));
    }
    for (const [, name] of text.matchAll(/^CONFIRMED ([a-z][a-z0-9-]{0,63})$/gm)) lines.push('Finding ' + name);
  }
  return lines.join('\n');
}

const isRelease = (t: Task): boolean => t.kind === 'survey' && t.title === releaseTitle && t.role === 'enduser';

/**
 * After a merge: start the release survey of a project that asked for one every so many merges (mate add --release-check), unless one
 * is still open. Returns a line to show, or null when none is due. It never throws and hardly waits: the merge before it is done, and
 * its own report and cleanup must not depend on this. What cannot start is said, and the next merge tries again.
 */
export function dueReleaseCheck(project: Project, env: NodeJS.ProcessEnv): string | null {
  const every = project.releaseCheck;
  if (!every) return null;
  try {
    return startDueCheck(project, every, env);
  } catch (err) {
    return `release check: not looked at, the next merge tries again: ${(err as Error).message}`;
  }
}

function startDueCheck(project: Project, every: number, env: NodeJS.ProcessEnv): string | null {
  return withLock(lockPath('health-' + project.name, env), () => {
    const tasks = listTasks(env).filter(t => t.project === project.name);
    const surveys = tasks.filter(isRelease).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    if (surveys.some(t => t.status !== 'closed' && t.status !== 'failed')) return null;
    const since = surveys.filter(t => t.status === 'closed').at(-1)?.createdAt ?? '';
    const merged = tasks.filter(t => t.merge && t.merge.at > since).length;
    if (merged < every) return null;
    try {
      const { task } = spawnMember({ project: project.name, title: releaseTitle, kind: 'survey', role: 'enduser', brief: releaseBrief }, {}, env);
      return `release check: ${merged} merges since the last one, so ${task.id} ${task.status === 'queued' ? 'is queued and starts when a lane is free' : task.status === 'failed' ? `was made but failed to start: ${task.summary ?? 'see mate status'}` : 'started'}`;
    } catch (err) {
      return `release check: due after ${merged} merges, but it could not start: ${(err as Error).message}`;
    }
  }, 60_000, 2_000);
}

export function health(args: string[], env: NodeJS.ProcessEnv): string {
  const [name, action, key, value] = args;
  const registered = findProject(loadProjects(env), name ?? '');
  const project = registered.name;
  if (action === 'release' && args.length <= 3 && (!key || key === '--dry-run')) {
    const plan = spawnMember({ project, title: releaseTitle, kind: 'survey', role: 'enduser', brief: releaseBrief }, { dryRun: key === '--dry-run' }, env).text;
    return key ? plan + '\n' + releaseBrief : plan;
  }
  let tasks = listTasks(env).filter(t => t.project === project);
  const releases = tasks.filter(t => isRelease(t) && ['done','closed'].includes(t.status));
  const path = join(stateDir(env), 'health', project + '.json');
  // The report itself, which reads git, comes after the lock: a merge waiting to look at release checks must not wait for it.
  const kept = withLock(lockPath('health-' + project, env), (): string | Health => {
    if (action === 'repair' && args.length === 4) {
      const survey = releases.find(t => t.id === key);
      const finding = slug(value);
      const text = survey ? report(survey, env) : '';
      const slow = latencies(text, registered.slowdownLimit).some(l => l.slow && l.name === finding);
      if (!survey || !(slow || text.split('\n').includes('CONFIRMED ' + finding))) throw new Error('No confirmed finding or slowdown over the limit in a finished release survey for this project.');
      if (!backlogActive(env)) throw new Error('Repair requires a configured backlog.');
      const id = 'repair-' + createHash('sha256').update(JSON.stringify([project, key, finding])).digest('hex').slice(0, 16);
      if (findItem(id, env)) return 'Already recorded ' + id;
      addItem({id, repo: project, kind: 'build', title: 'Reproduce and fix ' + finding + ' from release survey ' + survey.id + ' with a regression test and fresh review'}, env);
      return 'Queued ' + id;
    }
    const data = readJson<Health>(path, {corrections: [], escaped: 0, reverts: []});
    if (action === 'revert' && args.length === 3 && key) {
      if (!tasks.some(t => t.id === key && t.merge)) throw new Error('Expected a merged task from this project.');
      if (!data.reverts.includes(key)) data.reverts.push(key);
    } else if ((action === 'escaped' || action === 'correction') && args.length === 3) {
      const id = slug(key);
      const entry = data.corrections.find(c => c.slug === id);
      if (entry) {
        entry.count++;
        delete entry.check;
      } else data.corrections.push({slug: id, count: 1});
      if (action === 'escaped') data.escaped++;
    } else if (action === 'tag' && args.length >= 4) {
      const tag = slug(key);
      const ids = args.slice(3);
      const unknown = ids.filter(id => !tasks.some(t => t.id === id && t.mode));
      if (unknown.length) throw new Error('Expected builds of this project: ' + unknown.join(', '));
      for (const id of ids) mutateTask(id, t => ({ corrections: [...new Set([...(t.corrections ?? []), tag])] }), env);
      tasks = listTasks(env).filter(t => t.project === project);
    } else if (action === 'protect' && args.length === 4) {
      const entry = data.corrections.find(c => c.slug === key);
      if (!entry) throw new Error('Unknown correction');
      entry.check = slug(value);
    } else if (args.length !== 1) throw new Error('Invalid health command. See mate help.');
    if (action) writeJsonAtomic(path, data);
    return data;
  });
  return typeof kept === 'string' ? kept : summary(registered, tasks, kept, releases, env);
}
