import { lstatSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { changeComparer, git, ownPaths } from './carry.ts';
import { runGh } from './github.ts';
import { home, lockPath, taskDataDir } from './paths.ts';
import { parsePrUrl, prBindingProblem, viewPr } from './pr.ts';
import { safeGitEnv } from './proc.ts';
import { mutateTask, requireTask, type Task } from './tasks.ts';
import { withLock } from './fsx.ts';

export interface ScreenshotEvidence {
  head: string;
  folder: string;
  attachments: string[];
  noScreen?: boolean;
  reason?: string;
  comment?: string;
  cleanupWarning?: string;
}

export const screenshotFolder = (id: string, env: NodeJS.ProcessEnv): string =>
  join(taskDataDir(id, env), 'screenshots');

const screenFile = /\.(html?|css|scss|sass|less|vue|svelte|jsx|tsx|storyboard|xib|ejs|erb|jinja2?|j2|blade\.php|astro|hbs|handlebars|mustache|pug|njk|liquid|twig|cshtml|razor|jsp)$/i;
const testFile = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[^/]+$/i;
const offScreenFile = /^(?:\.github\/|docs\/|(?:.*\/)?(?:cli|scripts|backend|server|migrations)\/)|(?:^|\/)(?:README|CHANGELOG|LICENSE)(?:\.[^/]+)?$/i;

function isVisible(files: string[] | undefined, evidence: ScreenshotEvidence | undefined): boolean {
  if (evidence?.noScreen) return false;
  const candidates = files?.filter((file) => !testFile.test(file));
  if (candidates?.some((file) => screenFile.test(file))) return true;
  return Boolean(evidence) || !(files?.length && candidates?.every((file) => offScreenFile.test(file)));
}

export function screenshotLine(t: Task, head: string, env: NodeJS.ProcessEnv, opts: { paths?: string[]; base?: string; pr?: string } = {}): string | undefined {
  try {
    const evidence = t.screenshots;
    const folder = evidence?.folder ?? screenshotFolder(t.id, env);
    const current = evidence && (evidence.noScreen
      ? changeComparer(t, opts.base)(evidence.head, head)
      : evidence.head === head);
    if (!isVisible(opts.paths ?? ownPaths(t, head, opts.base)?.paths, current || evidence?.attachments.length ? evidence : undefined)) return;
    if (evidence?.attachments.length && !current) return `Screenshots are outdated for this visible build. Earlier pictures are in ${folder}.`;
    if (current && evidence?.attachments.length) {
      if (t.mode === 'local-only') return `Screenshots are in ${folder}.`;
      const pr = opts.pr ?? t.pr;
      if (pr && evidence.comment?.startsWith(pr + '#issuecomment-')) return evidence.cleanupWarning;
      const why = evidence.reason ?? 'the pictures have not been uploaded to this pull request';
      return `Screenshots missing from the pull request: ${why}. Pictures kept in ${folder}.`;
    }
    return `Screenshots missing for this visible build: ${current && evidence?.reason ? evidence.reason : 'no pictures recorded for this revision'}.`;
  } catch (err) {
    return `Screenshots could not be checked: ${shortError((err as Error).message)}.`;
  }
}

const shortError = (s: string): string => {
  const line = s.trim().split(/[\r\n]/, 1)[0]!.replace(/^(?:gh:|Error:)\s*/i, '');
  return line.length > 160 ? line.slice(0, 157) + '...' : line;
};
const attachmentName = /^[a-z0-9][a-z0-9_.-]*\.(?:png|jpe?g|webp)$/i;

function attachmentArgs(id: string, env: NodeJS.ProcessEnv, entries: string[]): string[] {
  const folder = screenshotFolder(id, env);
  if (!entries.length || entries.length > 50) throw new Error('Supply 1 to 50 screenshot attachments.');
  if (realpathSync(folder) !== join(realpathSync(home(env)), 'data', id, 'screenshots')) throw new Error('The screenshots folder must not be a symlink.');
  return entries.flatMap((entry) => {
    const [name, alt, extra] = entry.split('#');
    if (!name || !attachmentName.test(name) || !alt?.trim() || extra !== undefined || /[\r\n]/.test(alt)) {
      throw new Error('Use --attach "filename.png#Before or after, screen and viewport" for images in the screenshots folder.');
    }
    const path = join(folder, name);
    const file = lstatSync(path);
    if (!file.isFile() || file.nlink !== 1 || !file.size) throw new Error(`Screenshot ${name} must be a nonempty regular file in ${folder}.`);
    return ['--attach', `${path}#${alt}`];
  });
}

function upload(t: Task, evidence: ScreenshotEvidence, url: string, env: NodeJS.ProcessEnv): { comment: string; cleanupWarning?: string } {
  const cwd = t.worktree ?? t.repo!;
  const ref = parsePrUrl(url);
  const binding = prBindingProblem(t, ref);
  if (binding || (t.pr && t.pr !== url)) throw new Error(binding ?? `This build recorded ${t.pr}, not ${url}`);
  const view = viewPr(url, cwd, env);
  const branch = prBindingProblem(t, ref, view.headRefName);
  if (branch || view.state !== 'OPEN' || view.headRefOid !== evidence.head) {
    throw new Error(branch ?? 'The open pull request must show the same revision as the pictures');
  }
  const marker = `<!-- mate-screenshots:${t.id} -->`;
  const body = `${marker}\n\n### Before and after\n\nScreenshots at \`${evidence.head}\`.`;
  const invoke = (args: string[]) => runGh(args, cwd, { ...safeGitEnv(env), GH_PROMPT_DISABLED: '1' });
  const failure = (result: ReturnType<typeof invoke>) =>
    shortError(result.error?.message || result.stderr.trim() || result.stdout) || 'GitHub CLI failed';
  const call = (args: string[]): string => {
    const result = invoke(args);
    if (result.status !== 0) throw new Error(failure(result));
    return result.stdout.trim();
  };
  const args = attachmentArgs(t.id, env, evidence.attachments);
  const repository = `repos/${ref.owner}/${ref.repo}/issues`;
  const comments = () => (JSON.parse(call(['api', '--hostname', 'github.com', '--paginate', '--slurp',
    `${repository}/${ref.number}/comments?per_page=100`])) as { id?: number; body?: string; user?: { id?: number } }[][]).flat();
  const accountId = () => Number(call(['api', '--hostname', 'github.com', 'user', '--jq', '.id']));
  const remove = (id: number) => call(['api', '--hostname', 'github.com', '-X', 'DELETE', `${repository}/comments/${id}`]);
  const existing = comments();
  const marked = existing.filter((entry) => entry.body?.startsWith(marker));
  const account = marked.length ? accountId() : undefined;

  const temp = mkdtempSync(join(tmpdir(), 'mate-screenshot-comment-'));
  let posted: ReturnType<typeof invoke>;
  try {
    const bodyFile = join(temp, 'body.md');
    writeFileSync(bodyFile, body);
    posted = invoke(['pr', 'comment', url, '--body-file', bodyFile, ...args]);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  const comment = posted.stdout.trim();
  const newId = comment.startsWith(url) ? Number(/^#issuecomment-([0-9]+)$/.exec(comment.slice(url.length))?.[1]) : NaN;
  const validId = Number.isSafeInteger(newId) && newId > 0;
  if (posted.status !== 0) {
    const reason = failure(posted);
    if (validId && !existing.some((entry) => entry.id === newId)) {
      try {
        const author = account ?? accountId();
        const partial = comments().find((entry) => entry.id === newId);
        if (author > 0 && partial?.user?.id === author && partial.body?.startsWith(marker)) remove(newId);
      } catch (err) {
        throw new Error(`${reason}. Could not remove the partial screenshot comment: ${shortError((err as Error).message)}`);
      }
    }
    throw new Error(reason);
  }
  if (!validId) throw new Error('GitHub CLI did not return a screenshot comment URL');

  let cleanupWarning: string | undefined;
  for (const entry of marked) {
    const id = entry.id;
    if (!account || entry.user?.id !== account || typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0 || id === newId) continue;
    try {
      remove(id);
    } catch (err) {
      cleanupWarning ??= `Could not remove the older screenshot comment: ${shortError((err as Error).message)}.`;
    }
  }
  return { comment, ...(cleanupWarning ? { cleanupWarning } : {}) };
}

interface ScreenshotOptions {
  attach?: string[];
  noScreen?: boolean;
  reason?: string;
  pr?: string;
}

export function recordScreenshots(id: string, opts: ScreenshotOptions, env: NodeJS.ProcessEnv): string {
  return withLock(lockPath(`screenshots-${id}`, env), () => {
    const t = requireTask(id, env);
    if (!t.mode || !t.repo || t.merge || t.status === 'closed') throw new Error('Screenshots are recorded for an open build.');
    const folder = screenshotFolder(id, env);
    if (t.remote) throw new Error('Record and upload screenshots from the build machine.');
    const attachments = opts.attach ?? [];
    const recapturing = attachments.length > 0 || opts.noScreen || opts.reason !== undefined;
    if ((opts.noScreen && (attachments.length || opts.pr || opts.reason !== undefined)) || (opts.reason !== undefined && (attachments.length || opts.pr))) {
      throw new Error('Use one of --attach, --no-screen or --reason. Use --pr only to upload pictures.');
    }
    let evidence = t.screenshots;
    if (recapturing) {
      if (!t.worktree || realpathSync(t.worktree) !== realpathSync(process.cwd())) throw new Error('Record screenshots from the build worktree.');
      const head = git(t.worktree, ['rev-parse', 'HEAD']);
      const status = git(t.worktree, ['status', '--porcelain']);
      if (head.status !== 0 || status.status !== 0 || status.stdout.trim()) throw new Error('Record screenshots at a clean, committed revision.');
      if (attachments.length) attachmentArgs(id, env, attachments);
      const reason = opts.reason === undefined ? undefined : shortError(opts.reason);
      if (opts.reason !== undefined && !reason) throw new Error('Give the reason screenshots are missing.');
      evidence = { head: head.stdout.trim(), folder, attachments, ...(opts.noScreen ? { noScreen: true } : {}), ...(reason ? { reason } : {}) };
      const recorded = evidence;
      mutateTask(id, () => ({ screenshots: recorded }), env);
    }
    if (!evidence || (!recapturing && !opts.pr)) throw new Error('Give --attach, --no-screen, --reason or --pr to upload recorded pictures.');
    if (opts.pr && (t.mode === 'local-only' || !evidence.attachments.length)) throw new Error('Uploading needs a PR build with recorded pictures.');
    if (!opts.pr) return evidence.noScreen ? 'Recorded that there is no screen change.' : evidence.reason ? `Screenshots missing: ${evidence.reason}.` : `Screenshots kept in ${folder}.`;
    const pictures = evidence;
    try {
      const uploaded = upload(t, pictures, opts.pr, env);
      const { reason: _reason, cleanupWarning: _cleanup, ...saved } = pictures;
      mutateTask(id, () => ({ screenshots: { ...saved, ...uploaded } }), env);
      return [`Screenshots posted at ${uploaded.comment}.`, uploaded.cleanupWarning].filter(Boolean).join('\n');
    } catch (err) {
      const reason = shortError((err as Error).message);
      mutateTask(id, () => ({ screenshots: { ...pictures, reason } }), env);
      throw new Error(`Screenshots could not be uploaded: ${reason}. Pictures kept in ${folder}.`);
    }
  });
}

export function reviewScreenshots(t: Task, head: string, env: NodeJS.ProcessEnv): string {
  const evidence = t.screenshots;
  const location = evidence?.folder ?? screenshotFolder(t.id, env);
  const comment = evidence?.comment ? ` or ${evidence.comment}` : '';
  return `For visible changes, open the running page at ${head} with made-up data and compare it with the after screenshots in ${location}${comment}. Check each affected viewport and theme and report any mismatch or missing pictures.`;
}
