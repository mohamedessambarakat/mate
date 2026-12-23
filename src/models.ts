import { readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { codexHome } from './codex.ts';
import { agentKind, leadKind, loadConfig, validateConfig, type Config } from './config.ts';
import { readJson, withLock, writeJsonAtomic } from './fsx.ts';
import { probeModels, type ProbeInput } from './model-probe.ts';
import { configPath, lockPath, stateDir } from './paths.ts';
import { CATEGORIES, EFFORTS, type CategoryName, type Effort, type Profile } from './settings.ts';

/**
 * `mate models`: moves the lead's and the crew categories' models to the newest version of the same family, never to another family.
 *
 *   Claude Code  the aliases opus, sonnet, haiku and fable follow the newest version, so a full name (claude-opus-5-5) becomes its
 *                alias. Which version an alias means here is known only from an answer to a live call, never from a list in this file.
 *   Codex        has no aliases. Its own model list ($CODEX_HOME/models_cache.json) names the visible models and, for a retiring
 *                one, its replacement (`upgrade`).
 *
 * A new model is saved only after one live call with it worked (model-probe.ts). "locked": true in the config keeps a model as it is.
 */

type Setting = Pick<Profile, 'agent' | 'model' | 'effort' | 'locked'>;
type Choice = { model: string; effort?: Effort };

/** One model setting of the config, and what `mate models` makes of it. */
interface Row {
  where: 'lead' | CategoryName;
  /** Its place in the category's `use`; 0 for the lead. */
  index: number;
  agent: string;
  kind: 'claude' | 'codex' | 'other';
  /** The command that runs it. */
  command: string;
  model?: string;
  effort?: Effort;
  /** The newer choice. Left out: nothing to change, and `note` says why. */
  to?: Choice;
  note: string;
}

// ---------- Claude Code: aliases ----------

const FAMILIES = 'fable|opus|sonnet|haiku';
const SUFFIX = '(\\[[^\\]]+\\])?';
/** Names that already follow the newest version. */
const CLAUDE_ALIAS = new RegExp(`^(${FAMILIES}|best|default|opusplan)${SUFFIX}$`, 'i');
/** Anthropic's own full names: claude-opus-5-5, claude-opus-4-1-20250805, and the old order claude-3-5-sonnet-20241022. */
const CLAUDE_NAME = new RegExp(`^claude-(?:(${FAMILIES})-\\d+(?:-\\d{1,2})?|\\d+(?:-\\d{1,2})?-(${FAMILIES}))(?:-(?:\\d{8}|latest))?${SUFFIX}$`, 'i');

/** The family and version in any Claude model name, a cloud provider's id included; null when it names neither. */
function claudeVersion(name: string): { family: string; version: string } | null {
  const now = new RegExp(`claude-(${FAMILIES})-(\\d+)(?:-(\\d{1,2})(?!\\d))?`, 'i').exec(name);
  if (now) return { family: now[1]!.toLowerCase(), version: [now[2], now[3]].filter(Boolean).join('.') };
  const old = new RegExp(`claude-(\\d+)(?:-(\\d{1,2}))?-(${FAMILIES})`, 'i').exec(name);
  return old ? { family: old[3]!.toLowerCase(), version: [old[1], old[2]].filter(Boolean).join('.') } : null;
}

/** The user's own variable that decides what an alias means (from Claude Code's settings or the environment), or null. */
function aliasPin(alias: string, env: NodeJS.ProcessEnv): string | null {
  const name = `ANTHROPIC_DEFAULT_${alias.replace(/\[.*/, '').toUpperCase()}_MODEL`;
  let value = env[name];
  try {
    const settings = JSON.parse(readFileSync(join(env.CLAUDE_CONFIG_DIR || join(os.homedir(), '.claude'), 'settings.json'), 'utf8')) as { env?: Record<string, string> };
    value = settings.env?.[name] ?? value;
  } catch {
    // no readable settings file: the environment alone decides
  }
  return value ? `${name} makes it ${value}` : null;
}

function claudeChoice(s: Setting & { model: string }, env: NodeJS.ProcessEnv): Pick<Row, 'to' | 'note'> {
  if (CLAUDE_ALIAS.test(s.model)) return { note: aliasPin(s.model, env) ?? 'up to date' };
  const m = CLAUDE_NAME.exec(s.model);
  if (!m) return { note: "not checked: not one of Anthropic's own model names" };
  const alias = `${(m[1] ?? m[2])!.toLowerCase()}${m[3] ?? ''}`;
  const pin = aliasPin(alias, env);
  // Claude Code itself lowers an effort the model does not take, so the effort always carries over.
  return { to: { model: alias, ...(s.effort ? { effort: s.effort } : {}) }, note: [s.effort ? `effort: ${s.effort}, kept` : '', pin ?? ''].filter(Boolean).join('; ') };
}

// ---------- Codex: its own model list ----------

interface CodexModel {
  slug: string;
  visible: boolean;
  /** The efforts it takes; null when the list does not say. */
  efforts: string[] | null;
  upgrade?: { model: string; retiresAt?: string };
}

type CodexList = { models: CodexModel[]; days: number };

const DAY_MS = 24 * 60 * 60_000;
/** Codex refreshes its list whenever it runs, so one this old says too little about today's models. */
const STALE_DAYS = 7;

/** Codex's model list, or why it cannot be used. */
function readCodexList(env: NodeJS.ProcessEnv, now: number): CodexList | string {
  const file = join(codexHome(env), 'models_cache.json');
  const again = 'Open Codex once, then run mate models again.';
  let raw: { fetched_at?: unknown; models?: unknown } | null;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? `Codex's model list is missing (${file}). ${again}` : `Codex's model list cannot be read (${file}). ${again}`;
  }
  const at = typeof raw?.fetched_at === 'string' ? Date.parse(raw.fetched_at) : NaN;
  if (Number.isNaN(at) || !Array.isArray(raw?.models)) return `Codex's model list has a form mate does not know (${file}).`;
  const days = Math.max(0, Math.floor((now - at) / DAY_MS));
  if (days >= STALE_DAYS) return `Codex's model list is ${days} days old (${file}). ${again}`;
  const models = (raw.models as Record<string, unknown>[]).flatMap((m): CodexModel[] => {
    if (typeof m?.slug !== 'string') return [];
    const levels = Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels.map((l: unknown) => (typeof l === 'string' ? l : (l as { effort?: unknown } | null)?.effort)).filter((l) => typeof l === 'string') : [];
    const up = m.upgrade as { model?: unknown; retirement_at?: unknown } | null | undefined;
    return [{ slug: m.slug, visible: m.visibility === 'list', efforts: levels.length ? levels : null, ...(typeof up?.model === 'string' ? { upgrade: { model: up.model, ...(typeof up.retirement_at === 'string' ? { retiresAt: up.retirement_at.slice(0, 10) } : {}) } } : {}) }];
  });
  return { models, days };
}

/** gpt-6.1-sol: the family is gpt-*-sol, the version 6.1. Only plain names match, so a slug is safe on a command line. */
function codexVersion(slug: string): { family: string; version: string } | null {
  const m = /^([a-z]+)-(\d+(?:\.\d+)*)(?:-([a-z]+))?$/.exec(slug);
  return m ? { family: `${m[1]}-*${m[3] ? `-${m[3]}` : ''}`, version: m[2]! } : null;
}

/** Above 0 when version a is newer than b: compared number by number, so 6.10 is newer than 6.9. */
function compareVersions(a: string, b: string): number {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}

/** The same effort, or the nearest lower one the model takes; null when it takes none that low. */
function fittingEffort(effort: Effort, takes: string[] | null): Effort | null {
  if (!takes) return effort;
  return EFFORTS.slice(0, EFFORTS.indexOf(effort) + 1).findLast((e) => takes.includes(e)) ?? null;
}

function codexChoice(s: Setting & { model: string }, list: CodexList): Pick<Row, 'to' | 'note'> {
  const own = codexVersion(s.model);
  if (!own) return { note: 'not checked: mate cannot read a family and version in this name' };
  const entry = list.models.find((m) => m.slug === s.model);
  const upgrade = entry?.upgrade;
  const retires = upgrade?.retiresAt ? `retires ${upgrade.retiresAt}` : '';
  const newest = list.models
    .filter((m) => (m.visible || m.slug === upgrade?.model) && codexVersion(m.slug)?.family === own.family && compareVersions(codexVersion(m.slug)!.version, own.version) > 0)
    .reduce<CodexModel | null>((best, m) => (best && compareVersions(codexVersion(best.slug)!.version, codexVersion(m.slug)!.version) >= 0 ? best : m), null);
  if (!newest) {
    if (upgrade) return { note: `${retires || 'Codex is replacing it'}; Codex suggests ${upgrade.model}, another family, so that choice is yours` };
    return { note: entry ? 'up to date' : "not in Codex's model list, and nothing newer in its family" };
  }
  if (!s.effort) return { to: { model: newest.slug }, note: retires };
  const effort = fittingEffort(s.effort, newest.efforts);
  if (!effort) return { note: `kept: ${newest.slug} is out but takes no effort as low as ${s.effort}` };
  return { to: { model: newest.slug, effort }, note: [effort === s.effort ? `effort: ${effort}, kept` : `effort: ${effort}, was ${s.effort} (${newest.slug} does not take that)`, retires].filter(Boolean).join('; ') };
}

// ---------- the config as rows ----------

interface Plan {
  rows: Row[];
  /** Lines about Codex's model list, when it could not be used or is not from today. */
  notes: string[];
}

function plan(config: Config, env: NodeJS.ProcessEnv, now = Date.now()): Plan {
  let list: CodexList | string | undefined;
  const row = (where: Row['where'], index: number, s: Setting, kind: Row['kind'], command: string): Row => {
    const base = { where, index, agent: s.agent, kind, command, ...(s.model ? { model: s.model } : {}), ...(s.effort ? { effort: s.effort } : {}) };
    if (s.locked) return { ...base, note: 'locked' };
    if (kind === 'other') return { ...base, note: `not checked: ${s.agent} is neither Claude Code nor Codex` };
    if (!s.model) return { ...base, note: `no model set: ${s.agent} uses its own default` };
    const setting = { ...s, model: s.model };
    if (kind === 'claude') return { ...base, ...claudeChoice(setting, env) };
    list ??= readCodexList(env, now);
    return { ...base, ...(typeof list === 'string' ? { note: 'not checked, see below' } : codexChoice(setting, list)) };
  };
  const lead = config.lead;
  const rows = [
    ...(lead?.agent ? [row('lead', 0, { ...lead, agent: lead.agent }, leadKind(config.agents[lead.agent]), config.agents[lead.agent]?.lead?.[0] ?? '')] : []),
    ...CATEGORIES.flatMap((name) => (config.categories?.[name].use ?? []).map((p, i) => row(name, i, p, agentKind(config.agents[p.agent]), config.agents[p.agent]!.member[0]!))),
  ];
  const notes = typeof list === 'string' ? [`${list} Codex models stay as they are.`] : list && list.days >= 1 ? [`Codex's model list is ${list.days} day${list.days === 1 ? '' : 's'} old.`] : [];
  return { rows: withoutDoubles(rows), notes };
}

/** Two entries of a category must not become the same model: spawn could no longer tell them apart. The first one moves. */
function withoutDoubles(rows: Row[]): Row[] {
  const key = (r: Row, model: string | undefined): string => `${r.where} ${r.agent} ${model}`;
  const taken = new Set(rows.filter((r) => !r.to).map((r) => key(r, r.model)));
  return rows.map((r) => {
    if (!r.to) return r;
    const k = key(r, r.to.model);
    if (!taken.has(k)) {
      taken.add(k);
      return r;
    }
    return { ...r, to: undefined, note: `kept: ${r.where} already has ${r.to.model}` };
  });
}

/** One line per setting. `version` is what an alias turned out to mean, known only after a live call. */
function table(rows: (Row & { version?: string })[]): string[] {
  const target = (r: Row & { version?: string }): string => (r.to ? `${r.to.model}${r.version ? ` (now ${r.version})` : ''}` : '');
  const width = (of: (r: Row & { version?: string }) => string): number => Math.max(...rows.map((r) => of(r).length));
  const [where, model, to] = [width((r) => r.where), width((r) => r.model ?? r.agent), width(target)];
  return rows.map((r) => `  ${r.where.padEnd(where)}   ${(r.model ?? r.agent).padEnd(model)}  ${r.to ? `->  ${target(r).padEnd(to)}   ${r.note}` : r.note}`.trimEnd());
}

const NO_MODELS = 'config.json names no lead model and no categories yet: run mate setup.';

/** `mate models`: from local files only, no model call. */
export function modelsText(env: NodeJS.ProcessEnv): string {
  const { rows, notes } = plan(loadConfig(env), env);
  if (!rows.length) return NO_MODELS;
  const next = rows.some((r) => r.to) ? 'mate models update tries each new model with one tiny call and saves the ones that work.' : 'Nothing to update.';
  return [...table(rows), '', ...notes, next].join('\n');
}

// ---------- update and undo ----------

interface Change {
  where: Row['where'];
  index: number;
  agent: string;
  from: Choice;
  to: Choice;
}

const NEXT_SESSION = 'The lead changes model with the next mate session.';
const undoPath = (env: NodeJS.ProcessEnv): string => join(stateDir(env), 'models-undo.json');

type RawSetting = { agent?: string; model?: string; effort?: string; locked?: boolean };
type RawConfig = { lead?: RawSetting; amigo?: RawSetting; categories?: Partial<Record<CategoryName, { use: RawSetting[] }>> };

/** Does this setting of the file still say exactly this? The file may hold spaces that reading it trims. */
const says = (s: RawSetting | undefined, agent: string, c: Choice, effortToo = true): s is RawSetting => s?.agent?.trim() === agent && s.model?.trim() === c.model && !s.locked && (!effortToo || s.effort === c.effort);

/**
 * Change config.json itself, not the validated copy: every other setting stays as the user wrote it. `edit` gets the settings of one
 * place (the lead, or a category's models). The result is validated as a whole before it replaces the file.
 */
function editConfig(env: NodeJS.ProcessEnv, edit: (at: (where: Row['where']) => RawSetting[]) => void): void {
  withLock(lockPath('config', env), () => {
    loadConfig(env); // reports a broken file without quoting it
    const raw = JSON.parse(readFileSync(configPath(env), 'utf8')) as RawConfig;
    const before = JSON.stringify(raw);
    edit((where) => (where === 'lead' ? [raw.lead ?? raw.amigo ?? {}] : (raw.categories?.[where]?.use ?? [])));
    if (JSON.stringify(raw) === before) return;
    validateConfig(raw, configPath(env));
    writeJsonAtomic(configPath(env), raw);
  });
}

/** `mate models update`: prove every new model with one live call, then save the ones that work. `ok` is false when one did not. */
export async function updateModels(env: NodeJS.ProcessEnv): Promise<{ ok: boolean; text: string }> {
  const { rows, notes } = plan(loadConfig(env), env);
  if (!rows.length) return { ok: true, text: NO_MODELS };
  const input = (r: Row): ProbeInput => ({ kind: r.kind as ProbeInput['kind'], command: r.command, ...r.to! });
  const key = (r: Row): string => `${r.command} ${r.to?.model}`;
  const inputs = new Map(rows.filter((r) => r.to).reverse().map((r) => [key(r), input(r)]));
  const answers = await probeModels([...inputs.values()], env);
  const results = new Map([...inputs.keys()].map((k, i) => [k, answers[i]!]));

  let ok = true;
  const kept = (r: Row, why: string): Row => ({ ...r, to: undefined, note: `kept: ${why}` });
  const tried = rows.map((r): Row & { version?: string } => {
    if (!r.to) return r;
    const result = results.get(key(r))!;
    const problem = result.ok ? (r.kind === 'claude' ? wrongAnswer(r, result.used) : null) : `${r.to.model} did not work here: ${result.reason}`;
    if (problem) {
      ok = false;
      return kept(r, problem);
    }
    const version = result.ok ? sameFamily(r, result.used)?.version : undefined;
    return { ...r, ...(version ? { version } : {}) };
  });

  const changes: Change[] = [];
  let done = tried;
  editConfig(env, (at) => {
    done = tried.map((r) => {
      if (!r.to) return r;
      const from: Choice = { model: r.model!, ...(r.effort ? { effort: r.effort } : {}) };
      const setting = at(r.where)[r.index];
      if (!says(setting, r.agent, from)) return kept(r, 'the config changed while the new model was tried; run it again');
      setting.model = r.to.model;
      if (r.to.effort !== from.effort) setting.effort = r.to.effort;
      changes.push({ where: r.where, index: r.index, agent: r.agent, from, to: r.to });
      return r;
    });
  });
  if (changes.length) writeJsonAtomic(undoPath(env), { at: new Date().toISOString(), changes });
  return {
    ok,
    text: [
      ...table(done),
      '',
      ...notes,
      ...(changes.length ? [`Saved ${configPath(env)}. mate models undo puts the old models back.`] : [inputs.size ? 'Nothing was changed.' : 'Nothing to update.']),
      ...(changes.some((c) => c.where === 'lead') ? [NEXT_SESSION] : []),
    ].join('\n'),
  };
}

/** The model of the asked family among those that answered. */
const sameFamily = (r: Row, used: string[]): { family: string; version: string } | undefined => used.map(claudeVersion).find((v) => v !== null && v.family === claudeVersion(r.model!)?.family) ?? undefined;

/** Why the answer does not prove a step forward: another family answered (a fallback), or the alias means an older version here. */
function wrongAnswer(r: Row, used: string[]): string | null {
  const alias = r.to!.model;
  const got = sameFamily(r, used);
  // Names without a family (a provider's own ids) say nothing either way.
  if (!got) return used.some((u) => claudeVersion(u)) ? `${alias} was answered by ${used.join(', ')}, another family` : null;
  return compareVersions(got.version, claudeVersion(r.model!)!.version) < 0 ? `${alias} is still ${got.version} here, older than this one. Update Claude Code, or look for an ANTHROPIC_DEFAULT_*_MODEL variable` : null;
}

/** `mate models undo`: put back what the last update changed. A setting edited since then is left alone. */
export function undoModels(env: NodeJS.ProcessEnv): { ok: boolean; text: string } {
  const last = readJson<{ changes: Change[] } | null>(undoPath(env), null);
  if (!last) return { ok: true, text: 'Nothing to undo: no update is recorded since the last undo.' };
  const lines: string[] = [];
  const width = Math.max(...last.changes.map((c) => c.to.model.length));
  let restored = 0;
  let leadRestored = false;
  editConfig(env, (at) => {
    for (const c of last.changes) {
      const settings = at(c.where);
      // Its own place first; the user may have moved entries since.
      const setting = [settings[c.index], ...settings].find((s) => says(s, c.agent, c.to, false));
      if (!setting) {
        lines.push(`  ${c.where.padEnd(7)}   ${c.to.model} was edited since the update: left alone`);
        continue;
      }
      setting.model = c.from.model;
      if (c.from.effort !== c.to.effort && setting.effort === c.to.effort) setting.effort = c.from.effort;
      lines.push(`  ${c.where.padEnd(7)}   ${c.to.model.padEnd(width)}  ->  ${c.from.model}`);
      restored++;
      leadRestored ||= c.where === 'lead';
    }
  });
  // The user just turned these down: the next session start must not offer them again.
  markTold(last.changes.map((c) => toldKey(c.from.model, c.to.model)), env);
  rmSync(undoPath(env), { force: true });
  return { ok: true, text: [...lines, '', restored ? `Saved ${configPath(env)}.` : 'Nothing was changed.', ...(leadRestored ? [NEXT_SESSION] : [])].join('\n') };
}

// ---------- the line at session start ----------

const toldPath = (env: NodeJS.ProcessEnv): string => join(stateDir(env), 'models-told.json');
const toldKey = (from: string, to: string): string => `${from} -> ${to}`;
const markTold = (keys: string[], env: NodeJS.ProcessEnv): void => writeJsonAtomic(toldPath(env), [...new Set([...readJson<string[]>(toldPath(env), []), ...keys])]);

/**
 * The digest's line about newer models, once per new version, or null. From local files alone, so a session start never waits for it;
 * any problem means no line (mate models shows it when asked).
 */
export function newerModelsLine(env: NodeJS.ProcessEnv): string | null {
  try {
    const told = readJson<string[]>(toldPath(env), []);
    // An alias the user pinned to a version is not news.
    const news = plan(loadConfig(env), env).rows.filter((r) => r.to && !told.includes(toldKey(r.model!, r.to.model)) && !(r.kind === 'claude' && aliasPin(r.to.model, env)));
    if (!news.length) return null;
    const what = [...new Map(news.map((r) => [toldKey(r.model!, r.to!.model), r])).values()].map((r) =>
      r.kind === 'claude' ? `${r.model} stays on that version, ${r.to!.model} follows the newest` : toldKey(r.model!, r.to!.model),
    );
    markTold(news.map((r) => toldKey(r.model!, r.to!.model)), env);
    return `MODELS (shown once): config.json can move to newer models: ${what.join('; ')}. Tell the user in one line; when they say yes, run mate models update.`;
  } catch {
    return null;
  }
}
