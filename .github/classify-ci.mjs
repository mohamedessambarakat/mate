import { execFileSync } from 'node:child_process';

// Keep the allowlisted modules limited to string/regex policy. Move any IO,
// dependency, clock, locale or platform API to a full-matrix module.
const portablePolicy = new Set(['src/commit.ts', 'src/risky.ts']);
const checkedText = new Set(['README.md', 'LICENSE', 'docs/FEATURE-MAP.md']);
// Backstop the allowlist against typical platform dependencies. A match even
// in a comment or string is enough to require the full matrix.
const platformDependency = /\b(?:import|require|process|globalThis|global|eval|Function|Date|Intl|Deno|Bun|WebAssembly|Worker|constructor)\b|\btoLocale\w*\b|\blocaleCompare\b/u;

function portablePolicyChange(path, base, head) {
  return [base, head].every((revision) => {
    const source = execFileSync('git', ['show', `${revision}:${path}`], { encoding: 'utf8' });
    return !platformDependency.test(source);
  });
}

// A PR runs on macOS when it touches the modules that start, stop or talk to processes, terminals and the file system, or
// when a line it adds or removes in other source is OS-specific. Everything runs there again on main.
const platformModule = /^src\/(?:capacity|command|fsx|nmdaemon|paths|proc|ram|session|terminal|worktree)\.ts$/;
const osSpecificLine = /^[+-].*(?:process\.platform|\bplatform\(|\b(?:win32|darwin|macos)\b|\w*(?:symlink|chmod|kill|umask)\w*\(|\bSIG[A-Z]{2,}\b|['\x22](?:node:)?(?:child_process|tty|net)['\x22]|\b(?:spawn(?:Sync|Agent)?|fork|exec(?:File)?Sync|execFile)\(|\b(?:detached|stdio|windowsHide|shell)\s*:)/m;

function needsMac(path, base, head) {
  if (/^test\/.+\.(?:ts|mjs)$/.test(path)) return false;
  if (!/^src\/.+\.ts$/.test(path) || platformModule.test(path)) return true;
  return osSpecificLine.test(execFileSync('git', ['diff', '--text', '-U0', '--no-renames', '--no-ext-diff', '--no-textconv', base, head, '--', path], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
}

function classify(base, head) {
  if (![base, head].every((sha) => /^[0-9a-f]{40}$/.test(sha ?? '') && !/^0+$/.test(sha))) return 'full';

  // Compare the trees that were actually checked out, including merge results
  // and force-push deletions. Disabling renames exposes both sides separately.
  const raw = execFileSync('git', ['diff', '--raw', '-z', '--no-renames', '--no-ext-diff', '--ignore-submodules=none', base, head, '--']);
  if (!raw.length) return 'full';
  const records = new TextDecoder('utf-8', { fatal: true }).decode(raw).split('\0');
  if (records.pop() !== '' || records.length % 2 !== 0) return 'full';
  for (let i = 1; i < records.length; i += 2) console.error(`Changed path ${JSON.stringify(records[i])}`);

  let lane = 'skip';
  for (let i = 0; i < records.length; i += 2) {
    const header = records[i];
    const path = records[i + 1];
    const modifiedFile = /^:100644 100644 [0-9a-f]+ [0-9a-f]+ M$/.test(header);
    const newFile = /^:000000 100644 [0-9a-f]+ [0-9a-f]+ A$/.test(header);
    if ((!modifiedFile && !newFile) || /[\u0000-\u001f\u007f\\]/u.test(path)) return 'full';

    if (checkedText.has(path) || /^(prompts|skills|roles)\/.+\.md$/.test(path)
      || (modifiedFile && portablePolicy.has(path) && portablePolicyChange(path, base, head))) {
      if (lane !== 'nomac') lane = 'linux';
      continue;
    }
    if (/^docs\/.+\.(?:md|html|png|jpe?g|svg)$/.test(path)) continue;
    // macOS runners queue for a long time, so a PR leaves them to the run on main unless it needs them.
    if (process.env.EVENT !== 'pull_request' || needsMac(path, base, head)) return 'full';
    lane = 'nomac';
  }
  return lane;
}

try {
  console.log(classify(process.env.BASE, process.env.HEAD));
} catch (error) {
  console.error(`Could not classify changes: ${error.message}`);
  console.log('full');
}
