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
      lane = 'linux';
      continue;
    }
    if (/^docs\/.+\.(?:md|html|png|jpe?g|svg)$/.test(path)) continue;
    return 'full';
  }
  return lane;
}

try {
  console.log(classify(process.env.BASE, process.env.HEAD));
} catch (error) {
  console.error(`Could not classify changes: ${error.message}`);
  console.log('full');
}
