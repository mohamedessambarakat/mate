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
}

export const screenshotFolder = (id: string, env: NodeJS.ProcessEnv): string =>
  join(taskDataDir(id, env), 'screenshots');

const screenFile = /\.(html?|css|scss|sass|less|vue|svelte|jsx|tsx|storyboard|xib)$/i;
const offScreenFile = /^(?:\.github\/|docs\/|(?:.*\/)?(?:tests?|__tests__|cli|scripts|backend|server|migrations)\/)|(?:^|\/)(?:README|CHANGELOG|LICENSE)(?:\.[^/]+)?$|\.(?:test|spec)\.[^/]+$/i;

function isVisible(files: string[] | undefined, evidence: ScreenshotEvidence | undefined): boolean {
  const possibleScreens = files?.filter((file) => !offScreenFile.test(file));
  if (possibleScreens?.some((file) => screenFile.test(file))) return true;
  if (evidence?.noScreen) return false;
  return Boolean(evidence) || !(files?.length && possibleScreens?.length === 0);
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
      if (pr && evidence.comment?.startsWith(pr + '#issuecomment-')) return;
      const why = evidence.reason ?? 'the pictures have not been uploaded to this pull request';
      return `Screenshots missing from the pull request: ${why}. Pictures kept in ${folder}.`;
    }
    return `Screenshots missing for this visible build: ${current && evidence?.reason ? evidence.reason : 'no pictures recorded for this revision'}.`;
  } catch (err) {
    return `Screenshots could not be checked: ${oneLine((err as Error).message)}.`;
  }
}

const oneLine = (s: string): string => s.trim().replace(/[\r\n]+/g, ' ').slice(0, 500);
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

function upload(t: Task, evidence: ScreenshotEvidence, url: string, env: NodeJS.ProcessEnv): string {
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
  const call = (args: string[], extra: NodeJS.ProcessEnv = {}): string => {
    const result = runGh(args, cwd, { ...safeGitEnv(env), GH_PROMPT_DISABLED: '1', ...extra });
    if (result.status !== 0) throw new Error(oneLine(result.error?.message ?? (result.stderr || result.stdout)) || 'GitHub CLI failed');
    return result.stdout.trim();
  };
  const args = attachmentArgs(t.id, env, evidence.attachments);
  const pages = JSON.parse(call(['api', '--paginate', '--slurp',
    `repos/${ref.owner}/${ref.repo}/issues/${ref.number}/comments?per_page=100`])) as { body?: string }[][];
  const found = pages.flat().filter((comment) => comment.body?.startsWith(marker));
  if (found.length > 1) throw new Error('Several screenshot comments already exist');
  if (found.length) {
    const editor = "node -e \"const fs=require('node:fs'), p=process.argv[1], old=fs.readFileSync(p,'utf8'); if (!old.startsWith(process.env.MATE_SCREENSHOT_MARKER)) throw Error('The screenshot comment is not the latest comment from this GitHub account'); fs.writeFileSync(p,process.env.MATE_SCREENSHOT_BODY);\"";
    return call(['pr', 'comment', url, '--edit-last', '--editor', ...args], { GH_EDITOR: editor, MATE_SCREENSHOT_MARKER: marker, MATE_SCREENSHOT_BODY: body });
  }
  const temp = mkdtempSync(join(tmpdir(), 'mate-screenshot-comment-'));
  try {
    const bodyFile = join(temp, 'body.md');
    writeFileSync(bodyFile, body);
    return call(['pr', 'comment', url, '--body-file', bodyFile, ...args]);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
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
      const reason = opts.reason === undefined ? undefined : oneLine(opts.reason);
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
      const comment = upload(t, pictures, opts.pr, env);
      if (!/^#issuecomment-[0-9]+$/.test(comment.slice(opts.pr.length)) || !comment.startsWith(opts.pr)) {
        throw new Error('GitHub CLI did not return a screenshot comment URL');
      }
      const { reason: _reason, ...saved } = pictures;
      mutateTask(id, () => ({ screenshots: { ...saved, comment } }), env);
      return `Screenshots posted at ${comment}.`;
    } catch (err) {
      const reason = oneLine((err as Error).message);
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
