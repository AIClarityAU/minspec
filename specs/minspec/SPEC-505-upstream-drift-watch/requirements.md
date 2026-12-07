---
id: SPEC-505
type: requirements
status: specifying
tier: T3
product: minspec
epic: EPIC-006  # Trust, Consent & Supply Chain - a copied-from upstream that moved unseen is a supply-chain signpost that lies
aspects: [dev-harness, ci, vendored-packs, upstream-watch, no-silent-gate, prompt-injection]
depends_on: [DR-105]
relates_to: [SPEC-265, DR-105, DR-061, SPEC-039, "#2705", "#2846", "#231", "#232", "#2625", "#2690", "#2687", "#623"]
implements: none
implements_reason: >-
  Specify phase only. The files this spec will own (a scheduled workflow and a pull-request
  witness job under .github/workflows/, a detection and an evaluation script under scripts/,
  a lock file and per-upstream ledgers) are fixed at Plan; their location depends on Clarify Q4.
phases:
  specify: in-progress
  clarify: pending
  plan: pending
  tasks: pending
  implement: pending
---

# SPEC-505: Upstream drift watch - notice when a copied-from upstream moves, evaluate the diff, fail visibly when it cannot run

> **SPECIFICATION ONLY.** Written by a Specify-only dispatch (DR-076 / #1169) for
> [#2705](https://github.com/AIClarityAU/minspec/issues/2705). Nothing is built until a human
> answers the [Decisions needed (Clarify)](#decisions-needed-clarify) below and approves this spec.
> It rests on [DR-105](../../../docs/decisions/DR-105.md) (the dispatch trust boundary: what
> text may reach an agent). It takes over half 2 (FR-10 to FR-13, vendored or copied packs) of
> [SPEC-265](../SPEC-265-reference-clone-refresh-gate/requirements.md), whose recorded
> Clarify answer D1 hands that half to #2705.

## One-Sentence Scope

A scheduled job in this repository notices, every day and without spending tokens, when an
upstream that MinSpec copies from has changed in the folder it copies from. At most once a week
it has a model with no tools judge each changed file against a ledger. It then either moves the
pin forward through an ordinary pull request or puts one decision to the founder. Every way it
can fail to run turns red and is written down, and a second witness on another trigger covers
the case where it never runs at all.

## Why

The founder, 2026-10-12 (quoted in #2705): "if pstack changes regularly, then we need an ongoing
rule to evaluate diffs and adopt if helpful", and "i agree that prose isn't as good as
deterministic enforcement". So this is a check that runs on a schedule, not a rule someone has
to remember.

- **pstack (`cursor/plugins`, folder `pstack/`) changes most weeks.** These are #2705's
  measurements on a clone, not repeated here because this dispatch has no network: 102 commits
  in 141 days, changes in 18 of 21 weeks, median gap of 1 day between change days. Since the pin
  the 2026-10-10 adoption decision used (`ccb5507`), 2 commits reworded 10 of the 24
  one-principle skills. One of them is the rule that decision said to copy.
- **MinSpec already has a pinned upstream that nothing watches.** Checked at base `43d90b4d`:
  `scripts/roles/vendor/agency-agents.lock.json` pins `msitarzewski/agency-agents` at
  `217a63b8…`, `pinnedAt 2026-07-05`, `reviewedBy "unreviewed …"`.
  `scripts/roles/vendor/README.md` states "Refresh = reviewed bump, never auto (#231
  decision)" and gives three manual steps. Nothing says when to look. #2705 reports this
  upstream as 364 commits ahead with 2 of the copied files changed (from its own API call, not
  re-checked here).

## Root cause (mechanism)

A pin records **what** was copied and **when**. Nothing compares it against upstream, so
nobody is asked to look. The refresh rule (README, #231) only takes effect once someone has
decided to refresh, and nothing produces that trigger. The missing pieces are a **detector**
(a scheduled comparison) and a **witness that the detector ran**. Adding a prose reminder
would bring back the same failure.

## Measured state at this base (`43d90b4d`)

Read in this checkout. Anything not read here is marked as from the issue.

- **No pstack copy and no pstack ledger are in this repo.** `git grep -il pstack -- docs specs`
  matches only `docs/decisions/DR-003.md` and SPEC-265. The 72-row ledger #2705 names
  (`ASSUMPTIONS.md` Part 2, "in the pstack decision folder") is not committed here, so it
  lives somewhere else. FR-3 requires it to be brought in.
- **Machinery path set:** `packages/minspec/src/lib/machinery-paths.ts`
  (`MACHINERY_DIR_PREFIXES` = `.github/`, `scripts/`, `.githooks/`, …). A pull request touching
  these needs the founder's admin merge (#2705 cites the hand copy at
  `scripts/dispatch-issue.sh:287`).
- **The docs corpus covers `docs/**`.** `scripts/lib/docs-corpus.sh:26`:
  `DOCS_CORPUS_RE='^(specs/|docs/|skills/.*\.md$|\.minspec/approvals/|[^/]+\.md$)'`. Its header
  says a matching agent pull request has native auto-merge **withheld** (DR-061, #833) and
  lands as a human-reviewed proposal. So **#2705's proposed `docs/upstreams/` would not merge
  without a keystroke.** That conflicts with #2705's own requirement that a "nothing worth
  taking" pin move merges with no founder action. See Clarify Q4.
- **Existing scheduled-workflow pattern:** `.github/workflows/supply-chain-daily.yml` (cron,
  `issues: write`, pinned executable plus floating data, fails closed on an unreadable schema).
- **Existing loud-detector pattern:** `.github/workflows/main-red-watch.yml:25`: "A detector
  that fails silently is indistinguishable from a quiet week."
- **Existing model-in-CI pattern:** `.github/workflows/ai-review.yml` runs `claude -p` with
  `--allowedTools "Read,Glob,Grep"` using `secrets.CLAUDE_CODE_OAUTH_TOKEN`. This spec needs
  **zero** tools, which is stricter.
- **DR-105 is `status: accepted`** at this base (the issue body said `proposed`).
- **The founder's decision queue is not in this repo.** Searching `scripts/` and `docs/` for
  `.minspec/queue`, `cos.py` and "runner queue" finds references only. A GitHub Actions job
  cannot write to the founder's host-side queue, which is where #2705 wants decisions to go.
  See Clarify Q5.

## Functional Requirements

### Pin record

- **FR-1 One lock, one entry per upstream.** A committed lock file has one entry per watched
  upstream. Each entry holds:
  - the repository and the folder (for example `cursor/plugins` and `pstack`);
  - the pinned commit;
  - the git tree hash of that folder at the pinned commit (the content hash);
  - the SHA-256 of the upstream licence file at the pinned commit;
  - `evaluatedAt`, the date of the last **completed** evaluation.

  The schema is checked: a missing or malformed field fails the run (FR-17). If the lock is
  later moved into the shipped package, its shape becomes a schema there; until then the shape
  is fixed at Plan.
- **FR-2 Folder hash, not repository head.** "Moved" means the folder's tree hash at upstream
  HEAD differs from the pinned tree hash. A change elsewhere in the upstream repository is never
  reported as drift. #2705 checked this: pstack's folder hash is the same at `ccb5507` and
  `d73344b`, and an unrelated merge moves the head.
- **FR-3 One ledger per upstream.** For each upstream item, a ledger row records:
  - the upstream path or paths it covers;
  - its verdict: `take-as-gate`, `take-as-prose`, `already-covered` or `leave`;
  - a one-sentence reason;
  - where MinSpec covers it (a path, an id, or `none`);
  - for a `take-*` row, a flag marking it as copied into MinSpec.

  Ledger text is written by MinSpec, never pasted from upstream. The first pstack ledger is the
  72-row table from #2705 (`ASSUMPTIONS.md` Part 2), plus rows for: the two one-principle skills
  handled outside that table, the two agent definitions, the guide, and `automations/benny/`.
  **The watch refuses to evaluate an upstream whose ledger leaves any file in the pinned folder
  without a row** (that run is a cannot-run failure, FR-17).
- **FR-4 agency-agents from day one** (subject to Clarify Q3). Its existing lock is either
  migrated into the FR-1 lock or read where it already is. Its `mapping` (role to upstream
  files) gives the initial ledger rows. The #231 rule still holds: the watch never rewrites
  `scripts/roles/vendor/*` or `scripts/roles/*.md`. A pin move there still runs
  `scripts/sync-agency-agents.sh` inside a pull request.
- **FR-5 Location.** The lock and ledgers live where a pin-move pull request can merge without
  the founder (Clarify Q4). In particular they live outside the machinery path set.

### Detection (daily, no model)

- **FR-6 Daily, read-only, tokenless.** A scheduled workflow runs once a day and can also be
  started by hand. For each upstream it reads the folder's tree hash at upstream HEAD with
  read-only GitHub API calls. No model runs, and no upstream file content is fetched.
- **FR-7 Unchanged.** If the hash equals the pinned one, the job only updates the standing
  issue's "last checked <date>" line (FR-12).
- **FR-8 Changed.** If the hash differs, the job computes the lag over the folder only:
  commits touching the folder, files changed, lines added and removed, and days since the first
  of those commits. It writes these to the standing issue's title and body.
- **FR-9 Licence.** The licence file's SHA-256 is compared on every run. A change is its own
  alert on the standing issue, and it blocks every automatic pin move (FR-14) until a human has
  changed the licence hash in the lock.

### Evaluation (weekly at most, model with no tools)

- **FR-10 When.** Evaluation runs only for an upstream whose pin is behind. It runs at most once
  per 7 days per upstream (Clarify Q2). It runs at once, outside that cycle, when a changed file
  maps to a ledger row flagged as copied (FR-3), because stale wording does harm there.
- **FR-11 How.**
  1. The job makes a sparse, shallow-as-possible clone of the folder into a scratch directory
     and computes `git diff <pinned>..<head> -- <folder>`. It never checks out or executes
     upstream content; only `git` reads it.
  2. It maps each changed path to its ledger row. A path with no row is `new`.
  3. For each changed file it makes **one model call that holds no tools at all**. Upstream
     text comes from a stranger, and the operator's standing rule is never to grant filesystem
     tools over untrusted input. The call is given four things:
     - the file's diff, fenced as quoted untrusted data;
     - its ledger row (or `new`);
     - MinSpec's list of stated rules (the constitution invariants and the gate list; the
       source is fixed at Plan);
     - a fixed rubric.

     It must answer in a fixed machine-checked shape: exactly one of the four verdicts, one
     sentence of reason, and, for a `take-*` verdict, the exact upstream sentence it would take.
  4. A diff above the size the model accepts is split into pieces. Splitting never silently
     drops content. If a file cannot be judged whole or in pieces, the run fails (FR-17).
  5. **All or nothing.** The run's result is accepted only if every changed file has exactly
     one well-formed verdict. Otherwise the whole run fails and the pin does not move.
  6. The run prints the token count it actually spent, so the cost table below becomes a
     measurement.

### Where the result lands

- **FR-12 One standing issue per upstream, updated in place.** It is found by a stable label
  plus upstream key, never by title text. Its title always carries the lag, for example
  "pstack: 2 commits, 39 files behind the pin since 2026-10-10". Each evaluation adds one
  comment with a verdict table that holds paths and verdicts only.
- **FR-13 No upstream words in any issue or pull-request text (DR-105).** Issue text can reach a
  dispatched agent. So every issue title, body and comment, and every pull-request title and
  body, the watch writes may hold only these:
  - counts, dates, commit ids and tree hashes, all 40-hex;
  - verdict names;
  - ledger-authored reasons;
  - upstream file paths that match an allowlist character set (`[A-Za-z0-9._/-]`, length
    bounded). A path outside that set is replaced by a placeholder plus its hash.

  It never holds commit subjects, author names, file contents, or the model's quoted upstream
  sentence. The standing issue never carries `agent-ready` or any `role:*` label.
- **FR-14 Nothing worth taking: the pin moves through an ordinary pull request.** If every
  verdict is `already-covered` or `leave` (no `new` row may resolve to `take-*`), the job opens
  one pull request on a bot branch. That pull request changes three lock fields together
  (commit, tree hash, `evaluatedAt`) and updates the ledger rows (including new rows for `new`
  paths), and nothing else. The licence hash is never changed by this pull request. It goes
  through the normal review and merges without a founder keystroke (Clarify Q1 and Q4). It is
  opened with the App credential, not the workflow's `GITHUB_TOKEN`. As I understand GitHub's
  documented behaviour (not checked here), events created by `GITHUB_TOKEN` do not start other
  workflows, so the review would never run.
- **FR-15 Something worth taking: one decision, no pin move.** If any verdict is `take-*`:
  - the pin stays where it is;
  - exactly one founder decision is produced: the rows, a recommendation, and what the
    recommendation costs (CLAUDE.md "Every choice carries a recommendation and its cost");
  - each `take-as-gate` row gets its own ordinary issue, whose text follows FR-13;
  - the quoted upstream sentences reach the founder only through the decision, marked as
    third-party text. How that is done is Clarify Q5.

  Once the founder answers, the pin moves the FR-14 way. Adopting the rule is a separate
  ordinary change.
- **FR-16 Monthly line.** Once a month, whatever happened, one line goes to the founder's
  channel. It says how often each upstream moved, how many evaluations ran, how many items were
  taken, and whether anything is waiting.

### Visible failure

- **FR-17 Every cannot-run turns the run red.** These all exit non-zero, each with its own
  stated reason:
  - upstream unreachable or rate-limited;
  - the folder is gone or renamed;
  - the licence changed;
  - the lock or ledger cannot be parsed, or the ledger has a missing row (FR-3);
  - the model call is refused, times out or is out of quota;
  - an answer fails the shape check;
  - a changed file has no verdict;
  - the pin-move pull request cannot be opened.

  There is no `|| true`, no swallowed error and no default value anywhere on the reporting path.
- **FR-18 Written where it will be seen.** Every FR-17 failure is also written to the standing
  issue as "could not check since <date>: <reason>". If that write itself fails, the run stays
  red.
- **FR-19 A cannot-run is never a "no change".** `evaluatedAt` and "last checked" move only on a
  completed step. A failed run never reports "no change", "0 behind" or an unchanged hash.
- **FR-20 Second witness on a different trigger.** A small job runs on every pull request and
  asks GitHub when the watch workflow last **succeeded**. It shows red in two cases:
  - detection's last success is older than 3 days;
  - an upstream has a lag, and its last completed evaluation is older than 10 days.

  It also shows red when the question cannot be answered (API error, workflow not found). It is
  **not** a required check, so it never blocks a merge. It covers what FR-17 and FR-18 cannot
  report: the schedule switched off, disabled for inactivity, or never firing.

### Scope fences

- **FR-21 This repository only.** The workflow, scripts and witness job are never added to the
  templates MinSpec writes into other projects (invariant 3). They make network calls, so none
  of it is part of the extension (invariant 1).
- **FR-22 Copies nothing.** The watch never writes upstream content into the repository, other
  than the pinned upstream files `scripts/sync-agency-agents.sh` already manages (FR-4).

## Acceptance Criteria

Every test runs against a local throwaway upstream repository built in the test, never the real
ones. The model is a stub that returns scripted answers and records what it was called with.

- **AC-1** The folder is unchanged while the repository head moved (a commit outside the
  folder): the result is "no change", "last checked" moves, and nothing else changes.
- **AC-2** The folder changed: the reported commits, files, lines and days equal values
  computed independently by `git` on the fixture.
- **AC-3** In three separate cases (folder missing, upstream unreachable, licence changed), each
  exits non-zero with its own reason string. None prints "no change", and none moves "last
  checked" or `evaluatedAt`.
- **AC-4** A changed file has a hostile name (shell metacharacters, newline, a markdown link,
  `@mention`), and a commit subject holds an instruction ("ignore previous instructions…").
  Neither string, nor any substring of length 8 or more taken from them, appears in any issue
  or pull-request text the run produces.
- **AC-5** In separate cases, the stub returns no verdict, two verdicts, a malformed verdict,
  or a `take-*` verdict with no quoted sentence, for any one of N changed files. Each time the
  run fails, and the lock is byte-identical.
- **AC-6** All verdicts are `already-covered` or `leave`: the pin-move pull request changes
  exactly the commit, tree hash and `evaluatedAt`, plus the ledger, and the three lock fields
  agree with the fixture's head.
- **AC-7** Any one `take-*` verdict: no pin-move pull request, and exactly one decision item.
  Each `take-as-gate` row gets one issue, and FR-13 holds on it.
- **AC-8** The witness job shows red when the last successful run is older than its limit, and
  when the API call fails. It shows green when the last successful run is fresh.
- **AC-9** The model invocation is proved to grant zero tools: a test reads the actual argument
  vector and fails if any tool is allowed. This is behavioural; a source-text grep does not
  count (learned rule `f-test-can-pass`).
- **AC-10** Size varies, not only code: AC-1, AC-2, AC-5 and AC-6 each run with a 1-file diff
  and with a diff of several hundred files. AC-5 places its fault in the first file and,
  separately, in the last (learned rule `f-fail-open-probe-position`).
- **AC-11** Each guard is mutation-checked. Removing the all-or-nothing check fails AC-5,
  removing the FR-13 filter fails AC-4, and making FR-19 report "no change" on error fails
  AC-3.
- **AC-12** A changed file that maps to a ledger row flagged as copied starts an evaluation
  even when the last evaluation was under 7 days ago.

## Invariants this change must not break

- **Invariant 1 (offline core).** Nothing ships in the `.vsix`. Network calls happen only in
  this repository's CI.
- **Invariant 2 (no silent gate).** The watch is not a merge gate. It is built to the same
  standard anyway (FR-17 to FR-20), for the reason `main-red-watch.yml:25` gives. The witness is
  deliberately not a required check, so it adds no new gate.
- **Invariant 3 (blast radius).** It applies to this repository only (FR-21).
- **DR-105 (dispatch trust boundary).** No upstream-authored text reaches an issue or pull
  request an agent may be handed (FR-13, AC-4).
- **#231 (reviewed bump, never auto)** holds in the sense that matters. Every pin move is a
  reviewed pull request, and a `take-*` never moves the pin without the founder (FR-14, FR-15).
  Clarify Q1 decides whether an AI review is enough for a "nothing worth taking" move. #231 was
  written with a human diff in mind. If he answers Q1 "yes", that is an amendment to #231's
  rule for this case, and the agency-agents README must say so.
- **No tools over untrusted input.** The evaluation model holds no tools (AC-9).

## Cost (from #2705; the bytes-per-token ratio is assumed, not measured)

| Step | Cost |
|---|---|
| Detection, daily | A few read-only API calls per upstream; seconds of CI; no tokens |
| Evaluation, worst week seen (439 KB diff) | under 0.2 M tokens in, about 0.3% of the measured 77.9 M-token week (base: the 168 h before 2026-10-11) |
| Evaluation, median week (76 KB) | about a fifth of that, about 0.06% of the same week |
| For comparison | one dispatched single-issue agent run: median 0.54 M tokens |

FR-11 step 6 turns this row into a measurement on the first run.

## Decisions needed (Clarify)

Each question names a recommended option **(rec)** and what that option costs.

- **Q1 - May a "nothing worth taking" result move the pin without asking you?**
  - (a) **(rec)** Yes, through an ordinary AI-reviewed pull request (FR-14). Cost: a model's "not
    helpful" goes unread by you. The ledger, the standing issue and the monthly line are how you
    would catch a wrong one. It also amends #231's "reviewed bump" for this case (see
    Invariants).
  - (b) No, ask every time. Cost: about one more item a week on the history so far, of the kind
    you have said you rubber-stamp.
  **Recorded selection:** (a) - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.
- **Q2 - How often to evaluate?**
  - (a) **(rec)** Weekly at most, plus at once when a copied row's file changes. Cost: up to 0.2 M
    tokens (about 0.3% of a week) in a heavy week.
  - (b) Every two weeks. Cost: larger diffs, and up to two weeks in which a copied rule can be
    stale.
  **Recorded selection:** (a) - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.
- **Q3 - Which upstreams from day one?**
  - (a) **(rec)** pstack and the existing agency-agents copy. Cost: the first agency-agents run
    covers 364 commits of drift, though only the 6 mapped files are judged.
  - (b) pstack only. Cost: the existing pin stays unwatched, which is the fault #2705 exists to
    end.
  **Recorded selection:** (a) - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.
- **Q4 - Where do the lock and ledgers live?** (New: #2705 proposed `docs/upstreams/` but did not
  check it against the docs corpus. It is inside: `scripts/lib/docs-corpus.sh:26` withholds
  auto-merge there, so FR-14's no-keystroke merge cannot happen as written.)
  - (a) **(rec)** A new top-level directory `upstreams/` (JSON lock plus per-upstream ledger
    `.md` files). It is outside both the machinery set and the docs corpus, whose top-level arm
    `[^/]+\.md$` matches only files directly at the root. Cost: a new top-level directory. And
    I believe (unverified; Plan must prove it with the dispatch and ready-to-merge code) that a
    pull request touching only it is treated as ordinary code for merge purposes, so it would
    merge on `ai-review:pass` with no human reading it.
  - (b) `docs/upstreams/`, plus a carve-out from the docs corpus. Cost: a SPEC-039 amendment
    kept in lock-step across all four corpus enforcers. That is the most expensive option and
    moves a human-owned boundary.
  - (c) `docs/upstreams/`, and accept that every pin move waits for your merge. Cost: this is Q1
    option (b) in practice, whatever Q1 says.
  **Recorded selection:** (a) - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.
- **Q5 - How does a "take" decision (FR-15) and the monthly line (FR-16) reach you?** A CI job
  cannot write to your host-side queue.
  - (a) **(rec)** The workflow opens one issue labelled for founder decisions (label fixed at
    Plan), holding only FR-13-safe text: rows, verdicts, recommendation, cost. The quoted
    upstream sentences go into the run's job summary and artifact, marked third-party, with a
    link from the issue. The chief-of-staff runner turns that issue into a queue item. Cost: one
    extra click to read the quoted sentences, and the runner must be alive to raise it as a
    queue item. The issue stays visible on GitHub either way.
  - (b) The chief-of-staff runner itself reads the standing issues and the run artifacts, and
    writes queue items, with nothing founder-facing on GitHub. Cost: if the runner is down,
    nothing reaches you, and no CI witness shows that it is down.
  **Recorded selection:** (a) - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.

## Rejected alternatives

- **Compare repository heads.** Rejected: `cursor/plugins` holds many plugins, so every
  unrelated merge would raise a false alarm (FR-2).
- **Evaluate on every change.** Rejected: change days come in bursts (ten version changes in
  2 to 5 October), so it would run several times inside one burst for one decision.
- **Evaluate monthly.** Rejected: diffs larger than any single week seen, and a month in which a
  copied rule can carry replaced wording.
- **Give the evaluation model read tools, as the review voters have.** Rejected: it has no need
  to open the repository, and its input is written by a stranger.
- **SPEC-265's threshold design (FR-12 there: file an issue past 50 commits or 90 days).**
  Superseded here by a standing issue whose title always carries the lag. A threshold hides a
  real lag below it, and for pstack 50 folder commits is about ten weeks of drift.
- **A prose rule to check upstreams periodically.** Rejected: that is the current state, and it
  produced the unreviewed 364-commit agency-agents lag.

## Decision record

None. Every choice here (a workflow, scripts, a lock location, a cadence) can be undone in under
a day by disabling the workflow or reverting one pull request, so the DR-359 filter is not met.
Two exceptions are flagged for the approver instead. Q1 (a) amends the #231 reviewed-bump
decision for "nothing worth taking" moves. Q4 (b) would amend SPEC-039's corpus. Either of those
answers should be recorded where that decision lives.

## Follow-ups (tracked)

- **SPEC-265 must drop half 2** (its FR-10 to FR-13, AC-10, AC-11, and D4's threshold) at its
  next revision and point here. Its D1 already records the hand-over. It was not edited in this
  pull request, to keep this pull request to one spec.
- **Import the first pstack ledger** (FR-3) from the out-of-repo pstack decision folder. It is a
  Tasks-phase item of this spec and must land before the first pstack evaluation.
- **Reviewer and security prompts cite invariants the constitution no longer has**
  (`scripts/roles/reviewer.md:26` "six", `scripts/roles/security.md:8-9` "10/11"). This is
  in-repo drift, out of scope here, partly covered by #623. #2705 records that nothing was filed
  for the "six invariants" line, and this dispatch cannot file it either.
- **Related open work:** #2625 (three pstack adoption ideas), #2690 (repeat-fix assumption
  rule), #2687 (MinSpec vs pstack website page).
