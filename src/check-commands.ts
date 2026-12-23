import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { git, landingTip } from './carry.ts';
import { CHECK_KINDS, changeChecks, followPaths, loadChecks, makeText, orphans, within, type Check, type CheckKind } from './checks.ts';
import { findProject, loadProjects, type Project } from './config.ts';
import { quotedCredentials, secretContents } from './git.ts';
import { sharedWords } from './insights.ts';
import { cleanCommit } from './landing.ts';
import { sendMessage } from './steer.ts';
import { FINISHED, idBase, listTasks, mutateTask, requireTask, targetHead, type Task } from './tasks.ts';

/** `mate checks`: list, add and drop the checks the user's corrections became (checks.ts). Only the lead or the user runs it. */

export interface AddInput {
  kind?: string;
  says?: string;
  how?: string;
  covers?: string[];
  /** The build that makes it real. */
  build?: string;
  /** The builds where it was wrong, when that is not (only) `build`. */
  from?: string[];
  /** The user corrected what this check was for: strengthen or widen it instead of adding another. */
  sameAs?: string;
  /** The lead compared it with the one that reads alike: it is another problem. */
  different?: boolean;
}

const KIND_WORDS: Record<CheckKind, string> = { test: 'an automated test', lint: 'a lint rule', browser: 'a check in the browser', question: 'a question every reviewer must answer' };
const PERSONAL = /[\w.+-]+@[\w-]+\.[\w.]+|\+?\d(?:[\s().-]?\d){8,}/;
/** Lint configurations, by their usual names; a package.json or pyproject.toml counts when it configures one. */
const LINT_FILE = /(?:^|\/)(?:eslint\.config\.[cm]?[jt]s|\.eslintrc[^/]*|biome\.jsonc?|\.?oxlintrc[^/]*|\.stylelintrc[^/]*|stylelint\.config\.[cm]?js|\.golangci\.ya?ml|\.?ruff\.toml|\.flake8|\.pylintrc|\.rubocop\.yml|\.?clippy\.toml|\.swiftlint\.yml|detekt[^/]*\.ya?ml|checkstyle[^/]*\.xml|phpstan[^/]*\.neon[^/]*|\.?phpcs[^/]*\.xml[^/]*|analysis_options\.yaml)$/;

function plain(what: string, value: string | undefined, max: number): string {
  const text = value?.trim().replace(/\s+/g, ' ') ?? '';
  if (!text) throw new Error(`${what} is missing`);
  if (text.length > max) throw new Error(`${what} has ${text.length} characters: say it in at most ${max}, in your own words`);
  const added = [{ path: what, text }];
  if (secretContents(added).length || quotedCredentials(added).length) throw new Error(`${what} holds something that looks like a secret. Nothing was recorded.`);
  if (PERSONAL.test(text)) throw new Error(`${what} holds an email address or a phone number. Say it without personal data. Nothing was recorded.`);
  return text;
}

const treeOf = (repo: string, commit: string): string[] => git(repo, ['ls-tree', '-r', '-z', '--name-only', commit]).stdout.split('\0').filter(Boolean);

/** The covered paths as the records keep them. Each must exist, in the project or in the build's own work. */
function coverPaths(paths: readonly string[], p: Project, build: Task | null, tree: readonly string[]): string[] {
  const out = paths.map((raw) => {
    const path = raw.trim().replaceAll('\\', '/').replace(/^(?:\.\/)+/, '');
    const bare = path.replace(/\/+$/, '');
    if (!bare || bare === '.' || /^(?:\/|[A-Za-z]:)|(?:^|\/)\.\.(?:\/|$)|[\0\r\n*]/.test(path)) throw new Error(`--covers takes a file or folder inside the project, not "${raw}" (the whole project would cost time on every build)`);
    const disk = build?.worktree && !build.remote ? join(build.worktree, bare) : null;
    if (tree.some((f) => f.startsWith(`${bare}/`)) || (disk && existsSync(disk) && statSync(disk).isDirectory())) return `${bare}/`;
    if (tree.includes(bare) || (disk && existsSync(disk))) return bare;
    throw new Error(`${p.name} has no "${bare}"${build?.remote ? ' that this machine knows of (a remote build shows its files here once it is pushed): name the folder it is in' : ''}`);
  });
  return [...new Set(out)];
}

function hasLinter(p: Project, tip: string, tree: readonly string[]): boolean {
  if (tree.some((f) => LINT_FILE.test(f))) return true;
  const holds = (file: string, re: RegExp): boolean => tree.includes(file) && re.test(git(p.path, ['show', `${tip}:${file}`]).stdout);
  return holds('package.json', /"(?:eslintConfig|stylelint)"\s*:|"lint[^"]*"\s*:\s*"[^"]*(?:eslint|biome|oxlint|stylelint|next lint|ng lint|tslint)/) || holds('pyproject.toml', /^\[tool\.(?:ruff|flake8|pylint)/m) || holds('Cargo.toml', /^\[(?:workspace\.)?lints/m);
}

/**
 * The version the user corrected: the commit a finished build reported, or the one its clean worktree is at. A fix of merged work starts
 * from the wrong version. Undefined while the wrong work is not committed: the build then commits it first (makeText).
 */
function correctedCommit(build: Task, escaped: boolean): string | undefined {
  if (escaped) return build.baseSha ?? undefined;
  return (FINISHED.includes(build.status) ? targetHead(build) : undefined) ?? cleanCommit(build);
}

const quoted = (c: Check): string => `"${c.says.replace(/\.$/, '')}"`;
const where = (c: Check): string => c.covers.join(', ') || 'nothing yet';

/** The one line the lead passes on to the user. */
const userLine = (c: Check, verb: string): string => `Tell the user: ${verb} ${quoted(c)} (${KIND_WORDS[c.kind]}), for changes in ${where(c)}. Say "just this once" to drop it.`;

export function addCheck(name: string, input: AddInput, env: NodeJS.ProcessEnv): string[] {
  const p = findProject(loadProjects(env), name);
  const tasks = listTasks(env).filter((t) => t.project === p.name);
  const old = input.sameAs === undefined ? undefined : loadChecks(p.name, env).find((c) => c.id === input.sameAs && c.state !== 'removed');
  if (input.sameAs !== undefined && !old) throw new Error(`${p.name} has no check "${input.sameAs}" (see mate checks ${p.name})`);
  if (input.kind !== undefined && !CHECK_KINDS.includes(input.kind as CheckKind)) throw new Error(`--kind is one of ${CHECK_KINDS.join(', ')}, not "${input.kind}"`);
  const kind = (input.kind as CheckKind | undefined) ?? old?.kind;
  if (!kind) throw new Error(`add needs --kind ${CHECK_KINDS.join('|')}: the strongest one that can catch it, in that order`);

  const build = input.build === undefined ? null : requireTask(input.build, env);
  if (build && (build.project !== p.name || !build.mode)) throw new Error(`${build.id} is not a build of ${p.name}`);
  if (build && (build.merge || build.status === 'closed' || build.status === 'closing')) throw new Error(`${build.id} is ${build.merge ? 'merged' : build.status}, so it cannot make the check. Start the build that fixes this first (mate spawn --type fix), then add the check with --build <that build> --from ${build.id}. Nothing was recorded.`);
  if (!build && (kind !== 'question' || old?.state === 'waiting')) throw new Error(`A ${kind} check needs --build <id>, the open build that fixes this and proves the check. When the wrong work is merged already, start that build first (mate spawn --type fix). Nothing was recorded.`);
  const from = [...new Set([...(input.from ?? []), ...(build && !input.from?.length ? [build.id] : [])])];
  const unknown = from.filter((id) => !tasks.some((t) => t.id === id && t.mode));
  if (unknown.length) throw new Error(`Expected builds of ${p.name}: ${unknown.join(', ')}`);
  // Wrong in merged work, and not also in this build: the fix starts from the wrong version.
  const escaped = !(build && from.includes(build.id)) && from.some((id) => tasks.some((t) => t.id === id && t.merge));

  const tip = landingTip({ repo: p.path, mode: p.mode });
  if (!tip) throw new Error(`Could not read the default branch of ${p.path}`);
  const known = treeOf(p.path, tip);
  const head = build && targetHead(build);
  const tree = head ? [...known, ...treeOf(p.path, head)] : known;
  const covers = [...new Set([...(old?.covers ?? []), ...coverPaths(input.covers ?? [], p, build, tree)])];
  if (!covers.length) throw new Error('add needs --covers <file or folder>: the check holds for builds that change something there');
  if (kind === 'lint' && !hasLinter(p, tip, known)) throw new Error(`${p.name} has no linter, and mate never adds one. Use --kind test, else --kind question. Nothing was recorded.`);
  const says = input.says === undefined && old ? old.says : plain('--says', input.says, 160);
  const how = input.how === undefined ? old?.how : plain('--how', input.how, 1000);
  if (kind === 'browser' && !how) throw new Error('A browser check needs --how "<the steps, and what must be seen>"');

  const now = new Date().toISOString();
  const corrected = build && kind !== 'question' ? correctedCommit(build, escaped) : undefined;
  const check = changeChecks(p.name, env, (checks): Check => {
    const alike = old || input.different ? undefined : checks.find((c) => c.state !== 'removed' && (c.says.toLowerCase() === says.toLowerCase() || sharedWords(c.says, says).length > 0));
    if (alike) throw new Error(`This reads like ${alike.id}: ${quoted(alike)}. The same problem: use --same-as ${alike.id}. Another one: add --different. Nothing was recorded.`);
    const same = old && checks.find((c) => c.id === old.id);
    const c: Check = same ?? { id: '', kind, says, covers, from: [], state: 'waiting', created: now };
    if (!same) {
      const base = idBase(says);
      for (let n = 1; !c.id; n++) if (!checks.some((x) => x.id === (n === 1 ? base : `${base}-${n}`))) c.id = n === 1 ? base : `${base}-${n}`;
      checks.push(c);
    }
    // An active check of another kind cannot stay in force under the new one: it waits for its new proof.
    const changedKind = c.kind !== kind;
    Object.assign(c, { kind, says, covers, from: [...new Set([...c.from, ...from])], ...(how ? { how } : {}), ...(escaped ? { escaped: true } : {}) });
    if (changedKind) {
      c.state = 'waiting';
      delete c.at;
      delete c.proof;
    }
    if (build) c.build = build.id;
    delete c.corrected;
    if (corrected) c.corrected = corrected;
    if (kind === 'question' && c.state !== 'active') Object.assign(c, { state: 'active', since: now });
    return { ...c };
  });
  const out = [userLine(check, old ? 'Strengthened the check' : 'I added a check:')];
  if (build) {
    mutateTask(build.id, (cur) => ({ timings: { ...cur.timings, corrections: { count: (cur.timings?.corrections?.count ?? 0) + 1, first: cur.timings?.corrections?.first ?? now, latest: now } } }), env);
    if (kind === 'question') out.push(`${check.id}: every code review of a build that changes ${where(check)} must answer it, ${build.id}'s next one included.`);
    else if (build.status === 'queued' && !build.remote) out.push(`${check.id}: ${build.id} gets it in its instructions when it starts, and cannot merge until a reviewer has proven it.`);
    else out.push(`${check.id}: ${build.id} cannot merge until a reviewer has proven it.`, ...sendMessage(build.id, makeText(check), {}, env));
  } else out.push(`${check.id}: every code review of a build that changes ${where(check)} must answer it.`);
  return out;
}

export function dropCheck(name: string, id: string, once: boolean, env: NodeJS.ProcessEnv): string[] {
  const p = findProject(loadProjects(env), name);
  const c = changeChecks(p.name, env, (checks) => {
    const found = checks.find((x) => x.id === id && x.state !== 'removed');
    if (!found) throw new Error(`${p.name} has no check "${id}" (see mate checks ${p.name})`);
    const before = { ...found };
    Object.assign(found, { state: 'removed', removed: { at: new Date().toISOString(), why: once ? 'the user said just this once' : 'the user dropped it' } });
    delete found.build;
    return before;
  });
  const open = c.build && c.kind !== 'question' ? listTasks(env).find((t) => t.id === c.build && t.status !== 'closed' && !t.merge) : undefined;
  return [
    `Dropped ${id}: ${quoted(c)}. No build has to pass it any more.`,
    ...(open ? [`${open.id} may be writing it: tell it to leave the check out (mate send ${open.id}); the correction itself still stands.`] : []),
    ...(c.at ? [`Its ${c.kind === 'test' ? 'test' : 'rule'} stays in the project (${c.at.file}) until a build takes it out.`] : []),
  ];
}

/** A check that never failed for this long is shown as a candidate to drop. */
const QUIET_MS = 60 * 24 * 60 * 60_000;

export function checksText(name: string | undefined, all: boolean, env: NodeJS.ProcessEnv, now = Date.now()): string {
  const projects = name === undefined ? loadProjects(env) : [findProject(loadProjects(env), name)];
  const parts = projects.flatMap((p) => {
    const checks = loadChecks(p.name, env);
    if (name === undefined && !checks.some((c) => c.state !== 'removed')) return [];
    return [projectText(p, checks, all, env, now)];
  });
  return parts.join('\n\n') || 'No checks yet. One is added when the user corrects something (/check says so explicitly).';
}

function projectText(p: Project, stored: readonly Check[], all: boolean, env: NodeJS.ProcessEnv, now: number): string {
  const tip = existsSync(p.path) ? landingTip({ repo: p.path, mode: p.mode }) : null;
  const { checks, lost } = tip ? followPaths(p.path, tip, stored) : { checks: [...stored], lost: [] };
  const alone = orphans(checks, env).map((c) => c.id);
  const files = tip ? treeOf(p.path, tip) : [];
  const day = (iso: string | undefined): string => (iso ?? '').slice(0, 10);
  const watched = (c: Check): string => {
    const n = files.filter((f) => within(f, c.covers)).length;
    return `${n} file${n === 1 ? '' : 's'}`;
  };
  const block = (c: Check): string => {
    const inPlace = c.at && tip ? git(p.path, ['show', `${tip}:${c.at.file}`]).stdout.includes(c.at.name) : true;
    return [
      `  ${c.id}  [${c.kind}] ${c.says}`,
      ...(c.kind === 'browser' && c.how ? [`      steps: ${c.how}`] : []),
      `      for changes in ${where(c)}${c.covers.length ? ` (${watched(c)} now)` : ''}`,
      ...(c.at ? [`      ${c.at.file} :: ${c.at.name}${inPlace ? '' : ' - NOT THERE ANY MORE on the default branch: tell the user'}`] : []),
      ...(c.proof ? [`      proven by ${c.proof.review}: failed at ${c.proof.failed.slice(0, 12)}, passed at ${c.proof.passed.slice(0, 12)}`] : []),
      ...(c.state === 'active' && c.asked ? [`      asked in ${c.asked} merged build${c.asked === 1 ? '' : 's'}; ${c.lastFail ? `last failed ${day(c.lastFail)}` : 'never failed'}`] : []),
      ...lost.filter((l) => l.id === c.id).map((l) => `      GONE: ${l.path} is no longer in the project, so the check does not watch it. Point it at the right place (--same-as ${c.id} --covers <path>) or drop it.`),
      ...(c.build ? [`      ${c.build} ${c.kind === 'question' ? 'was corrected and answers it next' : `has to prove it${c.corrected ? ` (must fail at ${c.corrected.slice(0, 12)})` : ''}`}`] : []),
      ...(alone.includes(c.id) ? [`      NOBODY makes it real: give it to a build (mate checks ${p.name} add --same-as ${c.id} --build <id> --covers <path>) or drop it.`] : []),
    ].join('\n');
  };
  const of = (state: Check['state']): Check[] => checks.filter((c) => c.state === state);
  const quiet = of('active').filter((c) => (c.kind === 'question' || c.kind === 'browser') && now - Date.parse(c.lastFail ?? c.since ?? c.created) > QUIET_MS);
  const removed = of('removed');
  return [
    `${p.name}: ${of('active').length} active, ${of('waiting').length} waiting for proof, ${removed.length} removed${removed.length && !all ? ' (--all shows them)' : ''}`,
    ...of('active').map(block),
    ...(of('waiting').length ? ['Waiting for proof:', ...of('waiting').map(block)] : []),
    ...(quiet.length ? [`No failure in 60 days: ${quiet.map((c) => c.id).join(', ')}. Each takes review time on every build it applies to; ask the user whether to drop it.`] : []),
    ...(all && removed.length ? ['Removed:', ...removed.map((c) => `  ${c.id}  [${c.kind}] ${c.says} - ${day(c.removed!.at)}, ${c.removed!.why}`)] : []),
  ].join('\n');
}
