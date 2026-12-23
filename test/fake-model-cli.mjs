// A stand-in for `claude -p` and `codex exec` in the model check: logs each call, then answers as FAKE_MODELS says for the model:
// {"<model>": {"used": "<full name>"} | {"fail": "<message>"} | {"hang": true}}. A model it does not name works. argv[2] is claude or codex.
import { appendFileSync, readdirSync } from 'node:fs';

const [kind, ...argv] = process.argv.slice(2);
const model = argv[argv.indexOf(kind === 'claude' ? '--model' : '-m') + 1];
appendFileSync(process.env.FAKE_MODEL_LOG, `${JSON.stringify({ kind, model, argv, cwd: process.cwd(), files: readdirSync('.'), session: process.env.CLAUDE_CODE_SESSION_ID ?? null })}\n`);
const act = JSON.parse(process.env.FAKE_MODELS ?? '{}')[model] ?? {};
if (act.hang) setInterval(() => {}, 1000);
else if (kind === 'claude') {
  console.error('[claude-code:some_warning] {"model":"x"}');
  console.log(JSON.stringify({ type: 'result', is_error: Boolean(act.fail), result: act.fail ?? 'OK', padding: 'x'.repeat(5000), modelUsage: act.fail ? {} : { [act.used ?? 'claude-opus-5-6']: {} } }));
} else {
  console.log(JSON.stringify({ type: 'turn.started' }));
  console.log(JSON.stringify(act.fail ? { type: 'turn.failed', error: { message: act.fail } } : { type: 'turn.completed' }));
}
if (act.fail) process.exitCode = 1;
