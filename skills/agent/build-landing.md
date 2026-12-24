# Build landing

Read when a build reports a PR or ready branch, when deciding or watching landing, and before cleanup. `src/delivery.ts` owns the ready lines; `src/merge.ts` owns merge and after-merge steps.

The ready signal depends on the mode, and only for a non-draft PR: `no-mistakes` reports `done: PR <url> checks green` once CI is green; `direct-PR` reports `done: PR <url>` once the PR is open; `local-only` reports `done: ready in branch <branch>`. In no-mistakes mode the earlier plain `done` is the handoff, which code handles (`src/overlap.ts`): it starts the pipeline and the review of that commit together. Answer a handoff only when you are woken for one that `mate status <id>` shows as not started: decide, then `mate send <id> --validate` starts both.

A ready line is gated: one whose head exists only in the crew member's worktree reads as blocked with the reason. That is the gate working, not a stuck crew member: steer it on the commit the refusal names. A direct-PR crew member pushes that commit to its PR branch, a local-only one commits it on its branch, and a no-mistakes one re-validates it so the pipeline stays the one publisher.

After the build reports ready, the lead pipes a sanitized JSON report to `mate verify <id>`. Match the accepted full commit and copy each brief checkbox label exactly. Independently compare results with the original intent. Never include secrets or customer data. You can do this while the pipeline still runs: evidence for the handed-off commit keeps counting while the build's own change stays identical. Use low, normal, high or irreversible risk. High and irreversible work needs explicit approval, except high-risk work on a project where the user pre-approved `high-risk`. Mark failures fail and unavailable checks blocked. Either blocks landing until corrected. Recheck after any change to the code.

```json
{"head":"<full commit>","risk":"normal","criteria":[{"criterion":"Coupon reduces total","expected":"80","observed":"80","evidence":"cart.spec.ts - apply coupon","status":"pass"}]}
```

What the user typed into the crew member's tab is shown with its done (`mate wake drain`, `mate inbox`, `mate status <id>`). Until you have been shown it, a no-mistakes handoff does not start its pipeline and reviews, and `mate merge` stops once to show it. When it asks for new work, add their words to `## Intent` in `data/<id>/brief.md` and relay it before the review; `mate hold <id>` keeps the handoff from starting meanwhile. When it changes nothing, go on: the next look starts the checks.

The user's earlier corrections are gated here too (`corrections.md`): `mate status <id>` has a `check:` line for each one this build owes. The code review answers them by itself, a `browser` one by following its steps in the running app. Never word a review's answer yourself.

Before landing a fix for a bug or a recurring architecture mistake, ask the crew for the reproduction through the normal entry point, the exact verification command, and evidence that the check failed for the expected reason before the fix and passed afterward.

Reviews of a no-mistakes build start, repeat and send their findings back by themselves. For a direct-PR or local-only build, start one as soon as mate accepts the ready notice, while CI runs: `mate spawn --review <id>`. One review covers the code and, for a user-facing change, the running app. Give no brief (`< /dev/null`): code writes it from the original intent and criteria, limits a repeat to what changed since the last review of that role (high-risk work gets a full one) and lists earlier findings. Name no agent or model: mate picks another family than the builder's when the category has one. When its output says the same model family, tell the user if the change is high risk. Wait for green CI and all other gates before landing. Human approval never replaces independent review.

A docs-only build (`README.md`, text and images under `docs/`) needs no review unless it is high risk or a check asks for one. The reviewer reports PASS or FAIL with evidence; for a user-facing change it runs the app or command itself and looks at the affected flow, with screenshots where there is a screen, and says what it could not run. FAIL, missing evidence or changed code blocks landing; `mate status <id>` says which commit was reviewed and whether that covers the current one. For a direct-PR or local-only build send the findings back yourself, then review the fix. A review that crashed or was closed is yours to start again.

After two failed rounds code starts no more reviews and sends no findings, and `spawn --review` refuses. Tell the user what keeps failing and ask how to go on. When they want another round: `mate send <id>` the findings (first `no-mistakes axi abort` if a run is going), at the next `done` `mate send <id> --validate`, then `mate spawn --review <id> --approved-round`.

Before merging, read the screenshot line in `mate status <id>`. For a pipeline PR with pictures still in the task folder, run `mate screenshots <id> --pr <full URL>` once it opens. If the pipeline changed the accepted revision, have the builder refresh the pictures on that revision. Tell the user before merging when pictures are missing or outdated, with the reason. Continue once the normal landing gates pass. A failed upload keeps the files in the task folder. If a later comment by the same GitHub account prevents the CLI from updating the screenshot comment, edit the existing screenshot comment by its permalink with the new pictures.

Tell the user the PR's full `https://` URL copied from the ready line or `mate status <id>`, a short outcome summary, and the no-mistakes risk level when there is one. A user instruction to merge is explicit authority (`mate merge <id> --approved --expected-head <sha>`); `yolo`, with the kinds the user pre-approved for the project, is the only standing one. The watcher reads every recorded PR on its own cadence and wakes you when CI turns red (steer the crew member to fix it), when the PR turns green and mergeable, or when it is closed or merged on GitHub. `mate pr-check <id>` reads it live on demand.

When `mate merge` stops on a password, token or key given as a quoted value, show the user the file and the name it is assigned to, never the value, and ask whether it is real. Pass `--not-a-secret <file>` only for the files they cleared. A real one is removed from the branch's commits and rotated.

After a confirmed merge, `mate merge` (or the watcher, for a merge made on GitHub) refreshes the clone, fast-forwards the `live:` folder and cleans up once the landed-work test passes; `mate land <id>` finishes a cleanup that did not complete. Clean up any other build only after landing is confirmed. A refusal for uncommitted or unlanded work is a stop-and-investigate result, never an obstacle to bypass; `--force` only on the user's explicit word to discard. After cleanup, re-check the queue (`mate backlog ready`) and dispatch what has cleared.

### Affected tests

Every new build needs a unique, nonempty checkbox per outcome under `## mate spec`. Issue-only builds get a default reproduction check. Examples in code fences do not count.

For projects using Node's built-in test runner, opt into automatic selection in docs/FEATURE-MAP.md with this table. Include route and navigation columns if useful.

| Feature | Files | Tests | Related |
| --- | --- | --- | --- |
| Cart | src/cart/, src/totals.js | test/cart.test.js | Checkout |
| Checkout | src/checkout/ | test/checkout.test.js | Cart |

Use comma-separated repository paths, trailing slashes for directories and exact feature names. Crew `mate preflight` runs tracked Node test files for changed features and their immediate neighbors in either direction. Run it during implementation when the changed behavior is ready to exercise. Before publishing or requesting pipeline validation, use it to cover gaps in affected-test evidence for the final clean commit. `mate report done` retains its affected-test check and reuses a preflight pass recorded at the same clean commit. It runs Node directly inside the build worktree with crew permissions. Map entries cannot contain commands or globs. Projects using other runners should keep the existing human-readable map without these four headers.

For each selected test include a passing `Affected: test/cart.test.js` criterion with the observed result. A preflight run on a clean commit records the exact base, head and passing paths. Find matching paths in `mate status <id>` and reuse them for the corresponding criteria at the accepted revision. After a rebase or pipeline fix, use evidence from the new revision. Landing checks the committed map and accepted revision, including when a pipeline changes the head. The lead never runs scripts from the map. The reviewer sees the pinned comparison and matching mapped test paths. Supply the original intent and criteria in the review brief and leave the builder's rationale and verdict out. Reviewers independently inspect test relevance and cover evidence gaps and role-specific checks. They run focused checks and leave the full suite to CI or the pipeline. Run `node --test test/features.test.ts "test/checks*.test.ts" test/evidence.test.ts test/delivery.test.ts` for focused verification.
