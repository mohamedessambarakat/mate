import { occurrences } from './corrections.ts';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { addItem, backlogActive, findItem } from './backlog.ts';
import { findProject, loadProjects } from './config.ts';
import { readJson, withLock, writeJsonAtomic } from './fsx.ts';
import { lockPath, stateDir } from './paths.ts';
import { spawnMember } from './squad.ts';
import { reportPath } from './survey.ts';
import { listTasks, type Task } from './tasks.ts';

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

function summary(tasks: Task[], records: Health, releases: Task[], env: NodeJS.ProcessEnv): string {
  const landed = tasks.filter(t => t.merge);
  const verified = landed.filter(t => t.verification && t.verification.head === t.merge?.head && t.verification.criteria.length && t.verification.criteria.every(c => c.status === 'pass'));
  const repeated = [...occurrences(tasks)].filter(([,ids]) => ids.size > 1);
  const lines = [
    'Local task history',
    'Merged ' + landed.length + ', with passing evidence ' + verified.length,
    'Recorded reverts ' + records.reverts.length + (landed.length ? ' (' + (100 * records.reverts.length / landed.length).toFixed(1) + '%)' : ''),
    'Escaped regressions ' + records.escaped,
    'Reviews ' + tasks.filter(t => t.reviewOf).length + ', failed ' + tasks.filter(t => t.reviewOf && t.reviewVerdict === 'fail').length,
    ...repeated.map(([key,ids]) => 'Across builds ' + key + ' x' + ids.size),
    'Repeated corrections ' + new Set([...repeated.map(([key]) => key), ...records.corrections.filter(c => c.count > 1).map(c => c.slug)]).size,
    ...records.corrections.map(c => c.slug + ' x' + c.count + ' ' + (c.check ?? 'pending')),
  ];
  const latest = releases.sort((a,b) => b.createdAt.localeCompare(a.createdAt))[0];
  if (latest) {
    const text = report(latest, env);
    lines.push('Release survey ' + latest.id + ' at ' + latest.baseSha);
    const coverage = /^COVERAGE (\d+)\/(\d+)$/m.exec(text);
    lines.push(coverage && Number(coverage[2]) > 0 && Number(coverage[1]) <= Number(coverage[2]) ? coverage[0] : 'Coverage unknown');
    for (const [, name, before, after] of text.matchAll(/^LATENCY ([a-z][a-z0-9-]*) ([1-9]\d{0,8}) ([1-9]\d{0,8})$/gm)) {
      lines.push(name + ' latency change ' + (100 * (Number(after) / Number(before) - 1)).toFixed(1) + '%');
    }
    for (const [, name] of text.matchAll(/^CONFIRMED ([a-z][a-z0-9-]{0,63})$/gm)) lines.push('Finding ' + name);
  }
  return lines.join('\n');
}

export function health(args: string[], env: NodeJS.ProcessEnv): string {
  const [name, action, key, value] = args;
  const project = findProject(loadProjects(env), name ?? '').name;
  if (action === 'release' && args.length <= 3 && (!key || key === '--dry-run')) {
    const plan = spawnMember({ project, title: releaseTitle, kind: 'survey', role: 'enduser', brief: releaseBrief }, { dryRun: key === '--dry-run' }, env).text;
    return key ? plan + '\n' + releaseBrief : plan;
  }
  const tasks = listTasks(env).filter(t => t.project === project);
  const releases = tasks.filter(t => t.kind === 'survey' && t.title === releaseTitle && t.role === 'enduser' && ['done','closed'].includes(t.status));
  const path = join(stateDir(env), 'health', project + '.json');
  return withLock(lockPath('health-' + project, env), () => {
    if (action === 'repair' && args.length === 4) {
      const survey = releases.find(t => t.id === key);
      const finding = slug(value);
      if (!survey || !report(survey, env).split('\n').includes('CONFIRMED ' + finding)) throw new Error('No confirmed finding in a finished release survey for this project.');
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
    } else if (action === 'protect' && args.length === 4) {
      const entry = data.corrections.find(c => c.slug === key);
      if (!entry) throw new Error('Unknown correction');
      entry.check = slug(value);
    } else if (args.length !== 1) throw new Error('Invalid health command. See mate help.');
    const result = summary(tasks, data, releases, env);
    if (action) writeJsonAtomic(path, data);
    return result;
  });
}
