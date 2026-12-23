import { existsSync } from 'node:fs';
import { findProject, loadProjects, saveProjects, type Project } from './config.ts';
import { projectSetup, type Setup } from './detect.ts';
import { secretContents } from './git.ts';
import { nmConfigPath, overrideKey, readGuidance, removeGuidance, saveGuidance, type RetriesChange } from './nmconfig.ts';

/**
 * The test setup: how to install, start and test a project, worked out once from its files (detect.ts) and saved for the no-mistakes
 * pipeline in this machine's own config (nmconfig.ts), never in the project's repository. Without it the pipeline's Test step works
 * it out again on every run. `mate add` saves it and every no-mistakes build checks it, so it follows the project's files; an edit the
 * user made in the config file wins from then on.
 */

const command = (p: Project): string => `mate test-setup ${p.name}`;

const usesPipeline = (p: Project): boolean => p.mode === 'no-mistakes';

function setupOf(p: Project, env: NodeJS.ProcessEnv): Setup {
  if (!existsSync(p.path)) throw new Error(`its clone ${p.path} is missing`);
  const setup = projectSetup(p.path, env);
  const note = p.testSetup?.note;
  return note ? { ...setup, text: `${setup.text}\nFrom the user of this machine (this wins over the commands above, never over staying on this machine):\n${note}` } : setup;
}

/** A setting mate changed for every project on this machine is always said, also when the rest is not. */
const retriesOn = (change: RetriesChange, env: NodeJS.ProcessEnv): string[] =>
  change ? [`crash retries: ${change === 'added' ? 'added agent_crash_retries: 1' : 'switched agent_crash_retries from 0 to 1'} in ${nmConfigPath(env)}, so a pipeline step whose agent crashed is tried once more (set it to 0 there to keep it off)`] : [];
const retriesBack = (change: RetriesChange, env: NodeJS.ProcessEnv): string[] =>
  change ? [`crash retries: ${change === 'added' ? 'took agent_crash_retries out' : 'set agent_crash_retries back to 0'} in ${nmConfigPath(env)}, as it was before mate`] : [];

/**
 * Bring a project's saved test setup up to date. Never throws: a build or an add goes on without it. Returns what to tell the user:
 * nothing when nothing changed, unless `always`.
 */
export function updateTestSetup(p: Project, env: NodeJS.ProcessEnv, always = false): string[] {
  try {
    if (!usesPipeline(p)) {
      const r = removeGuidance(p.name, { last: lastPipelineProject(p, env) }, env);
      return [...(r.dropped === null ? [] : [`test setup: taken out of ${nmConfigPath(env)} (only no-mistakes projects use it)`]), ...retriesBack(r.retries, env)];
    }
    if (p.testSetup?.off) {
      const { retries } = saveGuidance(p.name, 'off', env);
      return [...(always ? [`test setup: off (${command(p)} --on turns it on)`] : []), ...retriesOn(retries, env)];
    }
    const remote = overrideKey(p.source);
    if (!remote) {
      const { retries } = saveGuidance(p.name, null, env);
      return [...(always ? ['test setup: not saved: no-mistakes keeps settings per git URL, and this project was added from a folder'] : []), ...retriesOn(retries, env)];
    }
    const setup = setupOf(p, env);
    const { placed, changed, retries } = saveGuidance(p.name, { project: p.name, remote, text: setup.text }, env);
    if (!changed && !always) return [];
    if (placed?.kind === 'edited') return always ? [`test setup: your own version in ${nmConfigPath(env)} is kept`, ...retriesOn(retries, env)] : retriesOn(retries, env);
    if (placed?.kind === 'taken') return always ? [`test setup: ${nmConfigPath(env)} already has test instructions for this repository; mate left them alone`, ...retriesOn(retries, env)] : retriesOn(retries, env);
    return [
      `test setup: ${changed ? 'saved' : 'up to date'} for the no-mistakes pipeline in ${nmConfigPath(env)} (see or change it: ${command(p)})`,
      // Once the user added lines of their own, they have answered this.
      ...(setup.gaps.length && !p.testSetup?.note ? [`test setup: mate did not find ${setup.gaps.join(', or ')}. Add what you know: ${command(p)} --note "<text>"`] : []),
      ...retriesOn(retries, env),
    ];
  } catch (err) {
    return [`test setup: not saved: ${(err as Error).message}`];
  }
}

/** Whether no other registered project uses the pipeline, so the setting mate added for all of them goes too. */
const lastPipelineProject = (p: Project, env: NodeJS.ProcessEnv): boolean => !loadProjects(env).some((x) => x.name !== p.name && usesPipeline(x));

/** After `mate remove`: take mate's part for this project out of the config. */
export function removeTestSetup(p: Project, env: NodeJS.ProcessEnv): string[] {
  try {
    const r = removeGuidance(p.name, { last: lastPipelineProject(p, env) }, env);
    if (r.kept) return [...retriesBack(r.retries, env), `Its test setup in ${nmConfigPath(env)} was changed by you, so it is still there: delete the block marked "mate test setup: ${p.name}" if you no longer need it.`];
    return [...(r.dropped === null ? [] : [`Took its test setup out of ${nmConfigPath(env)}.`]), ...retriesBack(r.retries, env)];
  } catch (err) {
    return [`Its test setup is still in ${nmConfigPath(env)}: ${(err as Error).message}`];
  }
}

/** `mate test-setup <project>`: show the setup, add the user's own lines (an empty note clears them), or turn it off or on. */
export function testSetupCommand(name: string, change: { note?: string; off?: boolean }, env: NodeJS.ProcessEnv): string[] {
  const projects = loadProjects(env);
  let p = findProject(projects, name);
  const out: string[] = [];
  if (change.note !== undefined || change.off !== undefined) {
    const note = (change.note ?? p.testSetup?.note ?? '').trim();
    const kind = secretContents([{ path: 'note', text: note }])[0]?.kind;
    if (kind) throw new Error(`The note holds what looks like a secret (${kind}). Name the environment variable that holds it instead; nothing was saved.`);
    const next: Project = { ...p, testSetup: { off: change.off ?? p.testSetup?.off, note } };
    p = findProject(saveProjects(projects.map((x) => (x.name === name ? next : x)), env), name);
    if (change.off) {
      // The user asked for it to go, so their own edit goes too; it is printed, so nothing is lost.
      const was = readGuidance(name, env).block;
      const r = removeGuidance(name, { edited: true }, env);
      if (r.kept) out.push(`The block marked "mate test setup: ${name}" in ${nmConfigPath(env)} has no end marker: delete it yourself.`);
      if (was?.edited && r.dropped !== null) out.push('Your own version was taken out. It said:', r.dropped, '');
    }
    out.push(...updateTestSetup(p, env, true), '');
  }
  const { block, retries } = readGuidance(name, env);
  const state = block ? (block.edited ? 'your own version (mate leaves it alone; delete the block to get mate\'s back)' : 'kept up to date by mate') : p.testSetup?.off ? 'off' : !usesPipeline(p) ? `not used: ${name} delivers ${p.mode}` : 'not saved yet';
  out.push(`${name}: ${state}`, `config: ${nmConfigPath(env)}`);
  if (retries) out.push(`agent_crash_retries: ${retries.value}${retries.mate === 'added' ? ' (added by mate)' : retries.mate ? ' (switched on by mate, was 0)' : ''}`);
  if (block) out.push('', block.text);
  else if (!p.testSetup?.off && usesPipeline(p)) {
    const setup = setupOf(p, env);
    out.push('', 'The next no-mistakes build saves this:', '', setup.text);
  }
  return out;
}
