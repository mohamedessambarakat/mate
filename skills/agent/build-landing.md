# Build landing

Read when a build reports a PR or ready branch, when deciding or watching landing, and before cleanup. `src/delivery.ts` owns the ready lines; `src/merge.ts` owns merge and after-merge steps.

The ready signal depends on the mode, and only for a non-draft PR: `no-mistakes` reports `done: PR <url> checks green` once CI is green; `direct-PR` reports `done: PR <url>` once the PR is open; `local-only` reports `done: ready in branch <branch>`. In no-mistakes mode the earlier plain `done` is the pipeline handoff: answer it with `mate send <id> --validate`.

A ready line is gated: one whose head exists only in the crew member's worktree reads as blocked with the reason. That is the gate working, not a stuck crew member: steer it on the commit the refusal names. A direct-PR crew member pushes that commit to its PR branch, a local-only one commits it on its branch, and a no-mistakes one re-validates it so the pipeline stays the one publisher.

After the build reports ready, the lead pipes a sanitized JSON report to `mate verify <id>`. Match the accepted full commit and copy each brief checkbox label exactly. Independently compare results with the original intent. Never include secrets or customer data. Use low, normal, high or irreversible risk. High and irreversible work needs explicit approval. Mark failures fail and unavailable checks blocked. Either blocks landing until corrected. Recheck after any change.

```json
{"head":"<full commit>","risk":"normal","criteria":[{"criterion":"Coupon reduces total","expected":"80","observed":"80","evidence":"cart.spec.ts - apply coupon","status":"pass"}]}
```

Before landing a fix for a bug or a recurring architecture mistake, ask the crew for the reproduction through the normal entry point, the exact verification command, and evidence that the check failed for the expected reason before the fix and passed afterward.

Before every landing, spawn a fresh independent code reviewer with `mate spawn --review <id>`. Supply the original intent and criteria, omit builder conclusions and prefer another model family when available. Spawn only on the clean, accepted commit. Mate leases a separate local checkout for remote builds and pipeline revisions that differ from the builder's checkout. Human approval never replaces independent review.

A user-facing change, including small tweaks, also needs `mate spawn --review <id> --role enduser`. The reviewer must report PASS - UI or PASS - INTERNAL followed by evidence. The enduser must independently report PASS with evidence. FAIL, missing evidence or a changed commit blocks landing. Fix, then review the new revision again.

Tell the user the PR's full `https://` URL copied from the ready line or `mate status <id>`, a short outcome summary, and the no-mistakes risk level when there is one. A user instruction to merge is explicit authority (`mate merge <id> --approved --expected-head <sha>`); `yolo` is the only standing one. The watcher reads every recorded PR on its own cadence and wakes you when CI turns red (steer the crew member to fix it), when the PR turns green and mergeable, or when it is closed or merged on GitHub. `mate pr-check <id>` reads it live on demand.

After a confirmed merge, `mate merge` (or the watcher, for a merge made on GitHub) refreshes the clone, fast-forwards the `live:` folder and cleans up once the landed-work test passes; `mate land <id>` finishes a cleanup that did not complete. Clean up any other build only after landing is confirmed. A refusal for uncommitted or unlanded work is a stop-and-investigate result, never an obstacle to bypass; `--force` only on the user's explicit word to discard. After cleanup, re-check the queue (`mate backlog ready`) and dispatch what has cleared.
