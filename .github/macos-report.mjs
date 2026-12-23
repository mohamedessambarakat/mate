import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const TITLE = 'macOS tests fail on main';

/**
 * Keep one issue open while the macOS job fails on main, since no merge waits for that job. `result` is the job's result as the
 * workflow sees it. Only "failure" and "success" say anything about macOS: a job no hosted runner picked up ends as "cancelled", and a
 * change that needs no macOS run as "skipped", so those leave the issue as it is. `gh` runs the GitHub CLI and returns its output.
 */
export function report({ result, repo, sha, runUrl }, gh) {
  if (result !== 'failure' && result !== 'success') return `macOS was not tested at ${sha} (${result}): unknown, not a failure`;
  // Only this workflow's own issues count: anyone can open one with the same title in a public repository.
  const open = JSON.parse(gh(['api', '--method', 'GET', `repos/${repo}/issues`, '-f', 'state=open', '-f', 'creator=github-actions[bot]', '-f', 'per_page=100']))
    .filter((issue) => issue.title === TITLE && !issue.pull_request)
    .map((issue) => String(issue.number));
  if (result === 'success') {
    for (const number of open) gh(['issue', 'close', number, '--repo', repo, '--comment', `macOS passes again at ${sha}: ${runUrl}`]);
    return open.length ? `macOS passes: closed #${open.join(', #')}` : 'macOS passes';
  }
  if (open.length) {
    gh(['issue', 'comment', open[0], '--repo', repo, '--body', `Still failing at ${sha}: ${runUrl}`]);
    return `macOS fails: updated #${open[0]}`;
  }
  const body = `The macOS job failed on main at ${sha}: ${runUrl}\n\nMerges do not wait for that job, so nothing else reports this. This issue closes itself when macOS passes on main again.`;
  gh(['issue', 'create', '--repo', repo, '--title', TITLE, '--body', body]);
  return 'macOS fails: opened an issue';
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { RESULT: result, REPO: repo, SHA: sha, RUN_URL: runUrl } = process.env;
  console.log(`::notice::${report({ result, repo, sha, runUrl }, (args) => execFileSync('gh', args, { encoding: 'utf8' }))}`);
}
