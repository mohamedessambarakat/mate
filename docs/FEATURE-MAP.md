# Feature map

These test files give focused feedback before opening a PR. The regular test suite and required CI checks still cover the wider workflow.

| Feature | Files | Tests | Related |
| --- | --- | --- | --- |
| Focused checks and reviewer handoff | src/features.ts, src/cli.ts, src/delivery.ts, src/squad.ts, src/remote.ts, skills/agent/build-landing.md, docs/FEATURE-MAP.md | test/features.test.ts | |
| Corrections as checks | src/checks.ts, src/check-commands.ts, skills/agent/corrections.md, skills/user/check/SKILL.md | test/checks.test.ts, test/checks-gate.test.ts, test/checks-overlap.test.ts | |
| User messages in a crew tab | src/said.ts | test/said.test.ts | |
| Crew startup and watcher wakes | src/watch.ts, src/squad.ts, src/tasks.ts, src/status.ts, src/report.ts | test/supervision.test.ts | Crew setup and landing |
| Accepted revision evidence | src/evidence.ts, src/reviews.ts, src/landing.ts, src/merge.ts, src/pr.ts | test/evidence.test.ts | |
| Visible build screenshots | src/screenshots.ts, src/cli.ts, src/delivery.ts, src/squad.ts, src/reviews.ts, src/merge.ts, src/tasks.ts, src/remote.ts, roles/reviewer.md, test/screenshots.test.ts, test/fake-gh.mjs | test/screenshots.test.ts | |
| The review a landing needs | src/reviews.ts, roles/reviewer.md | test/review-gate.test.ts, test/roles.test.ts | |
| Model updates | src/models.ts, src/model-probe.ts, src/settings.ts, src/setup.ts, src/digest.ts | test/models.test.ts | |
| Merge pre-approvals | src/preapproval.ts, src/risky.ts, src/projects.ts | test/preapproval.test.ts, test/preapproval-away.test.ts | |
| Turnaround measurement | src/timing.ts, src/turnaround.ts, src/control.ts | test/timing.test.ts | |
| Overlapping checks | src/overlap.ts, src/carry.ts | test/overlap-handoff.test.ts, test/overlap-return.test.ts, test/overlap-deliver.test.ts, test/carry.test.ts, test/review-gate.test.ts | |
| Test setup for the pipeline | src/detect.ts, src/nmconfig.ts, src/testsetup.ts | test/test-setup.test.ts | |
| Crew setup and landing | src/squad.ts, src/landing.ts | test/flow.test.ts, test/home.test.ts, test/safety-pr.test.ts | |
