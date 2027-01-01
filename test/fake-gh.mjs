// A stand-in for the GitHub CLI, used by the tests. It logs every call (FAKE_GH_LOG) and answers the calls mate makes.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

if (process.env.FAKE_GH_DELAY_MS) await new Promise(resolve => setTimeout(resolve, Number(process.env.FAKE_GH_DELAY_MS)));
const args = process.argv.slice(2);
const entry = { cwd: process.cwd(), args };
const bodyAt = args.indexOf('--body-file');
if (bodyAt >= 0) entry.body = readFileSync(args[bodyAt + 1], 'utf8');
if (process.env.FAKE_GH_LOG) appendFileSync(process.env.FAKE_GH_LOG, `${JSON.stringify(entry)}\n`);

if (args[0] === 'issue' && args[1] === 'view') {
  process.stdout.write(process.env.FAKE_GH_ISSUE ?? '{}');
  process.exit(0);
}
const commentFile = process.env.FAKE_GH_COMMENTS;
const readComments = () => existsSync(commentFile) ? JSON.parse(readFileSync(commentFile, 'utf8')) : [];
if (commentFile && args[0] === 'api' && args.some((arg) => /\/issues\/\d+\/comments\?/.test(arg))) {
  console.log(JSON.stringify([readComments()]));
  process.exit(0);
}
if (commentFile && args[0] === 'api' && args.includes('user')) {
  console.log('10');
  process.exit(0);
}
if (commentFile && args[0] === 'api' && args.includes('DELETE')) {
  if (process.env.FAKE_GH_DELETE_ERROR) {
    console.error(process.env.FAKE_GH_DELETE_ERROR);
    process.exit(1);
  }
  const id = Number(args.at(-1).split('/').at(-1));
  writeFileSync(commentFile, JSON.stringify(readComments().filter((comment) => comment.id !== id)));
  process.exit(0);
}
if (commentFile && args[0] === 'pr' && args[1] === 'comment') {
  if (process.env.FAKE_GH_ATTACHMENT_ERROR) {
    console.error(process.env.FAKE_GH_ATTACHMENT_ERROR);
    process.exit(1);
  }
  const comments = readComments();
  const id = Math.max(0, ...comments.map((comment) => comment.id)) + 1;
  const comment = { id, url: args[2] + '#issuecomment-' + id, body: entry.body, user: { id: 10, login: 'mate-test' } };
  comments.push(comment);
  for (const [index, arg] of args.entries()) {
    if (arg !== '--attach') continue;
    const [path, alt] = args[index + 1].split('#');
    if (!existsSync(path)) process.exit(1);
    comment.body += '\n![' + alt + '](https://example.invalid/image.png)';
  }
  writeFileSync(commentFile, JSON.stringify(comments));
  console.log(comment.url);
  if (process.env.FAKE_GH_PARTIAL_ATTACHMENT_ERROR) {
    console.error(process.env.FAKE_GH_PARTIAL_ATTACHMENT_ERROR);
    process.exit(1);
  }
  process.exit(0);
}
if (args[0] === 'pr' && args[1] === 'list') {
  console.log('FAKE-PR-LIST #1 add dark mode (open)');
  process.exit(0);
}
if (args[0] === 'run' && args[1] === 'list') {
  console.log('FAKE-RUN-LIST ci passed on main');
  process.exit(0);
}
if (args[0] === 'pr' && args[1] === 'create') {
  // FAKE_GH_FAIL_PR_ONCE names a marker file: the first create fails (and writes it), later ones succeed.
  const once = process.env.FAKE_GH_FAIL_PR_ONCE;
  if (once && !existsSync(once)) {
    writeFileSync(once, '');
    console.error('fake gh: pr create failed');
    process.exit(1);
  }
  console.log('https://github.com/example/repo/pull/7');
  process.exit(0);
}
// A pull request whose live state is a JSON file (FAKE_GH_PR): `pr view` prints it, `pr merge` merges it. With FAKE_GH_ORIGIN (a bare
// repo), a merge moves that repo's main to the PR head, as a fast-forward merge on GitHub would.
const prFile = process.env.FAKE_GH_PR;
// A PR file without headRefOid has the tip of its headRefName branch in FAKE_GH_ORIGIN, as on GitHub (the PR head is the pushed branch).
const readPr = () => {
  const pr = JSON.parse(readFileSync(prFile, 'utf8'));
  if (!pr.headRefOid && process.env.FAKE_GH_ORIGIN && pr.headRefName) {
    pr.headRefOid = execFileSync('git', ['--git-dir', process.env.FAKE_GH_ORIGIN, 'rev-parse', `refs/heads/${pr.headRefName}`], { encoding: 'utf8' }).trim();
  }
  return pr;
};
if (args[0] === 'pr' && args[1] === 'view' && prFile) {
  const pr = readPr();
  // FAKE_GH_UNKNOWN_READS: the first N reads say mergeable UNKNOWN, as while GitHub is still computing it.
  const unknown = Number(process.env.FAKE_GH_UNKNOWN_READS ?? 0);
  const reads = existsSync(`${prFile}.reads`) ? Number(readFileSync(`${prFile}.reads`, 'utf8')) : 0;
  writeFileSync(`${prFile}.reads`, String(reads + 1));
  if (reads < unknown) pr.mergeable = 'UNKNOWN';
  console.log(JSON.stringify(pr));
  process.exit(0);
}
if (args[0] === 'pr' && args[1] === 'merge' && prFile) {
  const pr = readPr();
  const pinned = args[args.indexOf('--match-head-commit') + 1];
  if (args.indexOf('--match-head-commit') < 0 || pinned !== pr.headRefOid) {
    console.error('fake gh: head commit does not match');
    process.exit(1);
  }
  if (process.env.FAKE_GH_ORIGIN) execFileSync('git', ['--git-dir', process.env.FAKE_GH_ORIGIN, 'update-ref', 'refs/heads/main', pr.headRefOid]);
  writeFileSync(prFile, JSON.stringify({ ...pr, state: 'MERGED', mergeCommit: { oid: pr.headRefOid } }));
  process.exit(0);
}
if (args[0] === 'api' && args.some((a) => /\/check-runs$/.test(a))) {
  // FAKE_GH_CHECK_RUNS: JSON lines {name, app, head_sha}, as mate's --jq filter prints them; "fail" fails the read.
  if (process.env.FAKE_GH_CHECK_RUNS === 'fail') {
    console.error('gh: Server Error (HTTP 502)');
    process.exit(1);
  }
  process.stdout.write(process.env.FAKE_GH_CHECK_RUNS ?? '');
  process.exit(0);
}
// What a merge would land, for the compare read and each commit read, as mate's --jq filters print them.
// FAKE_GH_PR_FILES: JSON lines {filename, status}, the PR's final files; "fail" fails the compare read. Unset: no files.
// FAKE_GH_PR_COMMITS: a JSON object {sha: [{filename, status}, ...]} in commit order; "fail" fails each commit read. Unset: one
// commit, the PR's head, holding the final files. FAKE_GH_PR_MERGES: a JSON list of the commit shas that are merge commits.

const fail = () => {
  console.error('gh: Server Error (HTTP 502)');
  process.exit(1);
};
const finalFiles = () => (process.env.FAKE_GH_PR_FILES ?? '').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
const prCommits = () => {
  if (process.env.FAKE_GH_PR_COMMITS === 'fail') fail();
  return process.env.FAKE_GH_PR_COMMITS ? JSON.parse(process.env.FAKE_GH_PR_COMMITS) : { [readPr().headRefOid]: finalFiles() };
};
const compareArg = args.find((a) => /\/compare\/[0-9a-f]+\.\.\.[0-9a-f]+$/.test(a));
if (args[0] === 'api' && compareArg && prFile) {
  if (process.env.FAKE_GH_PR_FILES === 'fail') fail();
  const commits = Object.keys(prCommits());
  // FAKE_GH_AFTER_COMPARE: JSON fields the PR takes right after this read (a base that moves or is retargeted meanwhile).
  if (process.env.FAKE_GH_AFTER_COMPARE) writeFileSync(prFile, JSON.stringify({ ...readPr(), ...JSON.parse(process.env.FAKE_GH_AFTER_COMPARE) }));
  console.log(JSON.stringify({ total: commits.length, commits, merges: JSON.parse(process.env.FAKE_GH_PR_MERGES ?? '[]'), files: finalFiles() }));
  process.exit(0);
}
const commitArg = args.find((a) => /\/commits\/[0-9a-f]{40}(\?|$)/.test(a));
if (args[0] === 'api' && commitArg && prFile) {
  const files = prCommits()[/\/commits\/([0-9a-f]{40})/.exec(commitArg)[1]];
  if (!files) {
    console.error('gh: Not Found (HTTP 404)');
    process.exit(1);
  }
  process.stdout.write(files.map((f) => JSON.stringify(f)).join('\n'));
  process.exit(0);
}
if (args[0] === 'api' && /\/rules\/branches\//.test(args.at(-1))) {
  // FAKE_GH_RULES_ERR: the rules read fails with this message (a 404, or GitHub's plan-gated 403).
  if (process.env.FAKE_GH_RULES_ERR) {
    console.error(process.env.FAKE_GH_RULES_ERR);
    process.exit(1);
  }
  console.log(process.env.FAKE_GH_RULES ?? '[]');
  process.exit(0);
}
if (args[0] === 'api' && /\/branches\/[^/]+$/.test(args.at(-1))) {
  console.log(process.env.FAKE_GH_BRANCH ?? JSON.stringify({ protected: false }));
  process.exit(0);
}
console.error(`fake gh: unexpected call: ${args.join(' ')}`);
process.exit(1);
