# CI quality gates

## Runtime contract

GitHub-hosted jobs use Node.js and explicitly qualify npm before installing the repository. Dependency installation uses `npm ci --ignore-scripts`; browser binaries are installed explicitly through Playwright so dependency lifecycle scripts do not become an implicit execution boundary.

The primary quality lane also replaces the installed Node declaration package ephemerally with the qualified primary Node runtime `@types/node` line before TypeScript validation. This prevents a newer declaration major in the locked developer toolchain from widening the compile-time API surface beyond the primary Node runtime runtime contract. The replacement is CI-local, does not rewrite `package-lock.json`, and is followed by an exact version assertion.

## CI workflow

### `quality`

The fast quality lane runs before browser-heavy coverage can be considered healthy:

- exact npm runtime check;
- lockfile install with lifecycle scripts disabled;
- exact primary Node runtime declaration-surface qualification;
- Prettier check;
- ESLint with zero warnings;
- TypeScript `--noEmit` check;
- browser-independent framework/runtime configuration contracts;
- semantic validation of Playwright JUnit/HTML evidence, including a minimum executed-test count;
- `npm audit --audit-level=high`.

Framework evidence is retained for triage. The test command remains authoritative; artifact/report generation cannot turn a failed command into success.

Playwright retains one CI retry for diagnostics and trace capture, but `failOnFlakyTests` is enabled whenever CI mode is active. A test that fails its first attempt and passes only on retry therefore remains a failed CI signal instead of being normalized into green evidence.

### `accessibility`

The job installs Chromium and runs the accessibility suite. A successful test command is followed by semantic evidence validation that requires:

- a valid Playwright `<testsuites>` JUnit root;
- at least 11 executed tests at the current coverage floor;
- zero recorded JUnit failures/errors;
- an accessibility-suite token proving the intended directory was discovered;
- a non-trivial HTML report.

The retained Playwright report embeds axe JSON/Markdown attachments. Upload runs even when earlier steps fail so available diagnostics survive the failure.

### `smoke`

Chromium, Firefox, and WebKit run independently. Every engine must execute the committed smoke contract and produce meaningful JUnit/HTML evidence. Reports are retained on success as well as failure so the matrix has inspectable proof rather than only a green job conclusion.

### `visual`

The pull-request visual lane has `actions: read` so it can locate and download the canonical baseline generated for the exact pull-request base SHA.

The job:

1. resolves the successful `Visual Baseline` workflow for `github.event.pull_request.base.sha`;
2. fails closed if that exact baseline cannot be found;
3. downloads its snapshot artifact;
4. installs Chromium explicitly;
5. compares desktop and mobile Chromium states;
6. preserves Playwright comparison evidence;
7. fails an unapproved visual mismatch;
8. if `visual-change-approved` is present, preserves the original mismatch, regenerates a clean candidate, reruns the visual suite, and validates successful evidence for at least 12 executed visual/integration project cases;
9. uploads the approved candidate separately from the original comparison evidence.

The visual job is skipped on ordinary `main` pushes because canonical generation belongs to the dedicated baseline workflow.

### `quality-gate`

This stable aggregation job runs with `if: always()` and evaluates the upstream conclusions explicitly. Pull requests require quality, accessibility, smoke, and visual success. Non-PR events require the non-visual lanes while accepting the deliberately skipped PR-only visual job.

Use the aggregator as the durable required CI status instead of coupling repository rules to every implementation job or matrix member.

## Visual Baseline workflow

Canonical snapshots are generated on each `main` commit, weekly refresh, and manual dispatch. The workflow:

1. qualifies the exact Node/npm runtime;
2. performs a script-disabled lockfile install;
3. installs Chromium explicitly;
4. generates desktop/mobile snapshots;
5. reruns the visual suite against the generated set;
6. validates successful JUnit/HTML execution evidence;
7. requires at least 12 PNG snapshots at the current baseline floor;
8. uploads the canonical snapshot tree and verification report.

A baseline is canonical only when this workflow run is successful. The snapshot artifact is therefore tied to both a GitHub workflow run and a specific commit SHA.

## Security workflow

Security controls are independent because their scopes and token permissions differ.

### CodeQL

JavaScript/TypeScript, Python, and Actions use CodeQL `security-extended`. Same-repository pull requests, pushes, schedules, and manual runs are analyzed. Fork pull requests skip CodeQL because an untrusted fork token cannot receive `security-events: write`; the stable security aggregator accounts for that deliberate permission boundary.

### npm advisory gate

The job performs a clean script-disabled install and then runs `npm audit --audit-level=low --json`. The repository-owned validator requires a successful version-2 report, a substantive development dependency graph, explicit nonnegative integer counters for every severity, consistent totals, and an empty vulnerability inventory. Any advisory, including LOW or informational findings, blocks the gate. Missing, malformed, contradictory, or error-shaped evidence cannot be treated as zero findings.

The security policy job executes the validator's positive and adversarial regression tests before scanner jobs start. The npm exit status remains authoritative, and the report is retained for triage even when validation fails. Trivy remains an independent control with its separately documented threshold; npm's stricter all-severity policy does not silently change Trivy's scope.

### Trivy repository gate

Trivy scans the repository filesystem with vulnerability, misconfiguration, and secret scanners. Fixed HIGH/CRITICAL dependency findings, supported HIGH/CRITICAL configuration findings, and gated secret findings retain a non-zero scan result. JSON evidence and a concise summary are preserved independently from npm Audit.

### Dependency Review

Pull requests invoke the immutable-pinned native Dependency Review action directly with the exact pull-request base and head SHAs. Introduced LOW-or-higher vulnerabilities block runtime, development, and unknown scopes. The job uses only `contents: read`, disables warning-only success, and does not receive an owner credential or check out pull-request code.

A final step requires the native action's actual success. An unavailable API, failed comparison, or skipped native action cannot become a passing dependency-review job through an availability fallback. npm Audit and Trivy remain independent required controls, not substitutes for this change-aware comparison. A native access failure must be diagnosed from its actual evidence; HTTP 403 alone does not prove a disabled dependency graph.

### `security-gate`

The stable security aggregator requires:

- npm Audit success;
- Trivy success;
- CodeQL success when token permissions permit CodeQL to run;
- Executed native Dependency Review success for pull requests, without availability-based bypass.

This gives branch protection one durable security status while keeping the underlying controls independently observable.

## Dependabot

npm retains its configured daily discovery. GitHub Actions discovery runs every calendar day at 09:00 America/New_York, with three-day stabilization for ordinary updates and a narrow cooldown exemption only for `github/codeql-action/*`. Workflow action references remain immutable full commit SHAs; Dependabot may update those pins while comments preserve the human-readable release.

TypeScript semver-major updates remain ignored until the installed `typescript-eslint` line declares compatibility with the target TypeScript major. This avoids automated PRs that violate a known peer-support boundary while leaving normal minor/patch maintenance enabled.

## Artifact taxonomy

- `framework-report-*` — framework/runtime contract JUnit + HTML evidence.
- `accessibility-report-*` — accessibility JUnit/HTML evidence containing axe attachments.
- `smoke-report-<browser>-*` — per-engine smoke proof and failure diagnostics.
- `visual-comparison-*` — PR comparison JUnit/HTML/test-result evidence on both passing and failing comparisons.
- `visual-review-*` — preserved expected/actual/diff state from an intentional or unapproved mismatch.
- `visual-candidate-*` — candidate snapshots generated only after explicit visual-change approval.
- `visual-baselines-linux-chromium` — canonical desktop/mobile snapshot tree for a successful baseline workflow run.
- `visual-baseline-report-*` — proof that generated canonical snapshots self-verified.
- `npm-audit-evidence-*` — machine-readable npm advisory evidence.
- `trivy-security-evidence-*` — machine-readable Trivy scan evidence and summary.

Artifact names include run, project, or PR context where needed to prevent matrix collisions.

## Permissions

Workflows begin with `contents: read`. Browser-test jobs never receive repository write access. CodeQL receives `security-events: write`; the PR visual job receives `actions: read` only for cross-run baseline retrieval. Third-party action references use immutable commit SHAs.

## Merge enforcement

A green workflow is advisory unless repository rules require it. Configure the `main` ruleset to require at minimum:

- pull requests;
- `CI / quality-gate`;
- `Security / security-gate`;
- human approval appropriate to repository ownership;
- Code Owner review for workflow/security-sensitive changes;
- stale-approval dismissal after new commits;
- review-thread resolution;
- force-push and deletion protection;
- tightly scoped or no bypass privileges.

Also enable GitHub Dependency graph for full Dependency Review coverage and create `visual-change-approved` with application privileges limited to trusted maintainers.

Repository-rule configuration is part of the framework's operational boundary. CI can prove a control ran; only branch/ruleset enforcement can make that result a merge precondition.

## Scanner currency and controller liveness

CodeQL initialization and analysis share one reviewed immutable revision and its patched default CLI. The protected scanner-policy guard executes in required security preparation and read-only governance tests. It rejects hidden or duplicate policy mappings, disabled or redirected discovery, broad cooldown exemptions, weekday-only schedules, mutable or mismatched scanner references, and revisions below the reviewed version floor.

Dependency governance and CodeQL Autofix retain their existing noncanceling mutex identities. Native `queue: max` preserves up to 100 pending runs without expanding proposal or merge authority. Autofix subscribes to the actual lowercase `security` producer and passes the original event context unchanged to the immutable canonical controller. Producer changes trigger integration tests; case drift, missing producer coverage and event-identity rewriting are rejected. The controller still requires successful security evidence for the exact current main before discovering live open alerts.

Package manifests, lockfiles, npm advisory thresholds, renderer calibration, canonical baseline rules, browser and accessibility gates, target boundaries, and distinct owner approval are unchanged. Native Dependency Review access was restored through the owner-admin prerequisite repair on 2026-12-21 and verified by actual Actions comparisons, including the Playwright dependency update in PR #128. The preserved strict enforcement from PR #125 is reconciled with current main: an unavailable comparison or a skipped native action fails its job instead of becoming a warned success. This repository-specific evidence does not establish settings or vulnerability absence elsewhere.
