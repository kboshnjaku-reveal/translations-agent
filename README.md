# translations-agent

A CLI that keeps your app's translation files in sync. Run it inside any git repository that contains JSON locale files (`en.json`, `fr.json`, …). It diffs the source locale against the last commit, finds added or changed keys, and uses an AI model to translate them into every target locale — writing results back into the right files. It never modifies application code, never deletes keys, and never re-translates keys that haven't changed.

---

## Quick Setup Guide

No Node required — just Podman (or Docker).

**Step 1 — clone and build the image:**

```bash
git clone git@github.com:logikcull/translation-agent
cd translation-agent
podman build -t translations-agent .
```

**Step 2 — run against any repo** (swap in your path and key):

```bash
podman run --rm \
  -v /path/to/your-app:/repo \
  -e ANTHROPIC_API_KEY=sk-ant-your-key-here \
  translations-agent --yes
```

Use `OPENAI_API_KEY` instead if you prefer the OpenAI provider. To authenticate via Amazon Bedrock instead of an API key, pass `-e CLAUDE_CODE_USE_BEDROCK=1 -e AWS_REGION=<region>` plus your AWS credentials (see [Providers](#providers)). The `--yes` flag is required — the container cannot answer interactive prompts.

---

## Getting started

### 1. Install

```bash
npm install
```

Requires Node ≥ 20.

### 2. Set your API key

```bash
cp .env.example .env
# edit .env and uncomment one of OPENAI_API_KEY / ANTHROPIC_API_KEY
```

If more than one provider is configured, the CLI will ask you to choose at startup. See [Providers](#providers) for the full list, including Amazon Bedrock.

### 3. Run inside your target repository

```bash
# Dev (no build step):
npx tsx /path/to/translations-agent/agent/index.ts

# Or after `npm run build`:
translations-agent
```

The agent prompts for confirmation before writing anything. Pass `--yes` to skip the prompt (for CI), or `--dry-run` to preview without writing.

### 4. Running with Podman / Docker (no Node required)

Clone the repo and build the image once:

```bash
git clone git@github.com:logikcull/translation-agent
cd translation-agent
podman build -t translations-agent .
```

Then run it from anywhere by mounting your target repo as a volume:

```bash
podman run --rm \
  -v /path/to/your-app:/repo \
  -e ANTHROPIC_API_KEY=sk-ant-your-key-here \
  translations-agent --yes
```

Use `OPENAI_API_KEY` instead if you prefer the OpenAI provider. The `--yes` flag is required — the interactive confirmation prompt cannot be answered inside a container.

---

## Providers

| Provider | How to select | Default model |
|---|---|---|
| OpenAI | Set `OPENAI_API_KEY` | `gpt-4o-mini` |
| Anthropic (direct API) | Set `ANTHROPIC_API_KEY` | `claude-opus-4-7` |
| Anthropic via Amazon Bedrock | Set `CLAUDE_CODE_USE_BEDROCK=1` plus AWS credentials and `AWS_REGION` | `us.anthropic.claude-sonnet-4-5-20250929-v1:0` |

If more than one provider is configured (e.g. both API keys, or an OpenAI key plus Bedrock), the CLI asks which one to use at startup.

**Amazon Bedrock notes:**

- No `ANTHROPIC_API_KEY` is needed for translation. The Claude Agent SDK authenticates through the standard AWS credential chain (environment variables, shared profile, or SSO), so set your AWS credentials and `AWS_REGION` alongside `CLAUDE_CODE_USE_BEDROCK=1`.
- The model must be a Bedrock model or inference-profile id (e.g. `us.anthropic.claude-sonnet-4-5-20250929-v1:0`), not a bare Anthropic alias.
- Model resolution precedence for the Anthropic provider: `--model` flag > `ANTHROPIC_MODEL` environment variable > provider default.
- **Web validation is the one exception to "no API key needed".** The web search step calls the Anthropic Messages API directly, not Bedrock, so it requires `ANTHROPIC_API_KEY`. With Bedrock-only credentials, translations still complete normally but the report shows `(web search failed)` for each locale. Either set `ANTHROPIC_API_KEY` alongside your Bedrock configuration (this does not trigger the provider-choice prompt) or pass `--no-web-validate`.

---

## Flags

| Flag | What it does |
|---|---|
| `--target-locale <code>` | Translate into one locale only (e.g. `--target-locale fr`); every other locale file is left untouched. Translates every key that locale file is missing or has empty, plus keys changed in the source locale. Use it to add a new language — see [Adding a new language](#adding-a-new-language). |
| `--dry-run` | Run the full pipeline (model calls, validation, scoring) but skip the final disk writes. Report stats are still produced. Progress is not checkpointed in dry-run mode, so an interrupted dry run starts over — the CLI warns about this at startup. |
| `--yes`, `-y` | Skip the interactive permission prompt. Use for unattended runs (CI, scripts). |
| `--json` | Emit the final report as JSON on stdout. Progress and tool-call narration are routed to stderr. |
| `--no-web-validate` | Disable web search validation (enabled by default). Web searches run as one deferred batch after all translations commit; the evidence (queries, sources, summaries) appears in the report but does not affect confidence scores. |
| `--glossary` | Build a translation glossary from existing locale files during pre-flight. Keys with a single exact match across all target locales skip the AI call entirely (score 100%, no web search). |
| `--source-locale <code>` | Override auto-detection of the source language (e.g. `--source-locale en-US`). |
| `--root <path>` | Operate on a directory other than the current working directory. |
| `--model <name>` | Use a specific model. Takes precedence over the `ANTHROPIC_MODEL` environment variable. Defaults: `gpt-4o-mini` (OpenAI), `claude-opus-4-7` (Anthropic), `us.anthropic.claude-sonnet-4-5-20250929-v1:0` (Bedrock). On Bedrock, pass a Bedrock model or inference-profile id. |
| `--no-html-report` | Disable HTML report generation. By default, each run writes `reports/translation-report-YYYYMMDD-HHMMSS.html`. |
| `--no-resume` | Skip loading a saved checkpoint and start from scratch. Progress is still checkpointed for future runs unless `--dry-run` is also set. |
| `--help`, `-h` | Print the help message. |


---

## Important: Git Tracking Requirements

The agent **detects changed keys by diffing your source locale file against the last git commit**. For the agent to see your changes, you must commit them to git before running it.

### What works ✓
- Source locale file is committed to git, you edit it locally, and run the agent
- Source locale file is newly added (never committed) — all keys are treated as "added"

### What doesn't work ✗
- Source locale file has changes but is **not committed** (only in working tree)
- Source locale file exists in working tree but was never added to git
- You expect changes to be detected from a **different branch** or **remote** without checking them out locally first

### In a Container

When running in Podman/Docker, be especially careful:

1. **Before mounting the repo** — ensure your source locale file **is committed to git** in the branch you're mounting. The agent runs inside the container and cannot commit for you.
2. **After editing locally** — if you edit the source file on your host machine, either:
   - Commit the changes to git before running the container, OR
   - Use `--no-resume` to force a fresh detection run (in case a stale checkpoint is hiding new changes)
3. **Check git state** — if you're unsure, run a dry-run first to see what the agent detects:
   ```bash
   podman run --rm -v /path/to/your-app:/repo \
     -e ANTHROPIC_API_KEY=sk-ant-your-key-here \
     translations-agent --dry-run --yes
   ```
   Inspect the "Total changed source-locale keys" in the output.

### Debug if Keys Aren't Detected

Inside the container (or your repo):
```bash
# See if the source file is tracked by git
git ls-files locales/en.json

# See the last committed version
git show HEAD:locales/en.json | head -10

# See the current working tree version
cat locales/en.json | head -10

# Check recent commits
git log -3 --oneline
```

If the committed and working-tree versions are identical, no changes will be detected. Commit your edits to git first.

### Examples

```bash
# Basic run — detect provider from .env, translate changed keys
translations-agent

# Preview without writing (good for PRs / CI gates)
translations-agent --dry-run --yes

# Machine-readable report for piping into jq, GitHub Actions, etc.
translations-agent --dry-run --yes --json | jq '.flaggedForReview'

# Use a cheaper model
translations-agent --model gpt-4o-mini

# Operate on a repo in another folder
translations-agent --root ../my-app

# Force a specific source locale and disable web validation
translations-agent --source-locale en-US --no-web-validate

# Start from scratch, ignoring any saved checkpoint
translations-agent --no-resume

# Fill in everything missing from French only (e.g. a newly added language)
translations-agent --target-locale fr
```

---

## Adding a new language

A normal run translates only the keys that **changed** in the source locale file since the last commit. A newly added language has no such changes, so a normal run finds nothing to do for it. Use `--target-locale` instead:

1. Create the new locale file next to the source file, containing just `{}` (e.g. `locales/fr.json`).
2. Run `translations-agent --target-locale fr` (no `--dry-run` — a dry run writes nothing and saves no progress).

The run:

- works on `fr.json` only — every other locale file, in every bundle, is left untouched (bundles without a `fr.json` are skipped);
- translates every source key that `fr.json` does not have, or has as an empty string, plus any keys changed in the source file since the last commit. Existing translations are never overwritten unless their source text changed;
- saves progress after every key. If it stops — a timeout, an expired login, Ctrl-C, a closed laptop — run the **same command** again and it continues where it left off. Keys already written to `fr.json` are not translated again.

For a large file (thousands of keys) expect a long run; see [Failure reasons](#failure-reasons) for what is printed if it stops early. Add one language at a time: run `--target-locale fr`, then `--target-locale de`. Progress saved for one language never causes keys to be skipped for another.

---

## What it does (and what it doesn't)

**Does:**

- Detects added and modified keys in your source-locale JSON since `HEAD`.
- Translates each changed key into every target locale present in the same directory.
- Processes all target locales for a given key in a single AI reasoning turn (efficient batching).
- Preserves placeholders (`{{var}}`, `{var}`, `${var}`, `%s`, `%d`), ICU plural/select syntax, HTML tags, and escape sequences.
- Applies per-locale grammar rules (formality, spelling, anti-patterns) defined in `data/locale-rules.json`.
- Scores each translation; low-confidence translations get a sibling `<key>__needsReview: true` flag rather than being dropped.
- Validates terminology against live web sources (unless `--no-web-validate`), run as one deferred batch after translation; the evidence is attached to the report for human reviewers.
- Builds a translation glossary from existing locale files when `--glossary` is set.
  Keys whose source value exactly matches a glossary entry across every target locale
  are committed directly without an AI call, scored at 100% confidence.
- Saves a checkpoint after each key group so a crashed or interrupted run can resume where it left off.
- Writes atomically (tmp + rename), so a crash mid-write leaves the original file intact.
- Writes a token usage ledger to `.translations-agent-usage.json` in your repo root.

**Does not:**

- Modify application code, refactor, or rename keys.
- Translate from a non-source locale.
- Delete existing keys.
- Re-translate keys whose values did not change.
- Stay interactive — it exits after one run by design.

---

## Output and review workflow

After a run, the CLI prints a report showing:

- Detected bundles (each directory containing source-locale JSON is its own bundle).
- Total changed keys, translated automatically, flagged for review.
- Updated files.
- Review queue — keys written with `__needsReview: true` and the reason.
- Failed key groups (if any) — groups that never committed, with the reason.
- Token usage for this run and cumulative totals.

### Failed key groups

On every provider (OpenAI, Anthropic, Anthropic via Bedrock), each key group is attempted up to two times. If a group still fails to commit (agent stall, API/network error such as a rate limit, per-turn timeout), the run never silently drops it and does not crash. Instead it:

- lists the group under a `FAILED (not translated)` section in the report (a `failedGroups` array in `--json` mode),
- keeps the checkpoint, so the next run retries only the failed groups,
- exits with code **3** instead of 0, so CI gates catch partial runs.

### Failure reasons

Every failure is printed with a category, and with whether it came from outside the script:

```
[group 812/6000] attempt 1/2 failed — LOGIN / CREDENTIALS (outside the script): API Error: 403 The security token included in the request is expired
```

| Category | Typical cause | What the run does |
|---|---|---|
| `LOGIN / CREDENTIALS` | Invalid API key, expired AWS/Bedrock session | **Stops early** (exit code 4) — every other group would fail the same way |
| `BILLING / QUOTA` | Out of credit, quota exhausted | **Stops early** (exit code 4) |
| `CONFIGURATION` | Unknown model id, model not enabled for the account/region | **Stops early** (exit code 4) |
| `RATE LIMIT` | Too many requests, Bedrock throttling | Waits 30s, then retries the group |
| `PROVIDER ERROR` | Provider overloaded or down (5xx) | Waits 15s, then retries the group |
| `NETWORK` | Connection lost, DNS failure | Waits 10s, then retries the group |
| `NO RESPONSE` | Nothing for 30s (could be either side) | Retries the group |
| `AGENT` | The model ended without committing a translation | Retries the group |

When the run stops early, it prints what happened, what to do (e.g. renew the AWS login), how many key groups are saved, and that re-running the same command continues from there.

If the run is stopped from outside — Ctrl-C (exit code 130), a closed terminal (129), or a CI/container timeout or `kill` (143) — it prints the same progress summary before exiting. A hard kill, crash or power loss cannot be intercepted; in that case the next run reports that the previous one ended unexpectedly, with the time progress was last saved. In every case the next run starts by saying why the previous one did not finish.

A confidence score below 0.85 produces an `__needsReview: true` sibling key. The translation is still written (best-effort), but you should treat it as a draft. Search your locales for `__needsReview` after a run, fix or accept each one, and delete the flag.

By default, each successful run also writes an interactive HTML report to:

`reports/translation-report-YYYYMMDD-HHMMSS.html`

Use `--no-html-report` to skip this artifact.

The HTML report includes per-locale web validation context when captured during the run:

- Web search queries
- Source/reference links found during web search
- Evidence summaries returned by the search step

Web validation is evidence-only: it gives reviewers real-world references to judge a translation against, but it does not change the confidence score or the `__needsReview` decision. The searches run as a single batched step after all translations have committed (you'll see `→ Running deferred web searches…` in the output), so they never slow down or interfere with the agent loop.

In `--json` mode, the same data lands on stdout as a single JSON object — useful for PR bots and CI gates:

```json
{
  "detectedBundles": 1,
  "sourceLocale": "en",
  "targetLocales": ["de", "es", "nl"],
  "changedKeys": 3,
  "translatedAuto": 7,
  "flaggedForReview": 2,
  "updatedFiles": ["locales/de.json", "locales/es.json", "locales/nl.json"],
  "reviewKeys": [
    { "bundle": "locales", "locale": "de", "keyPath": "checkout.legal", "reason": "..." }
  ]
}
```

---

## Checkpoint and resume

Each non-dry-run execution saves a checkpoint to `.translations-agent/state.json` in your target repository. If a run is interrupted (crash, timeout, Ctrl-C), stops early (exit code 4) or ends with failed key groups (exit code 3), the next run automatically picks up from where it left off — already-committed key groups are skipped — and first prints why the previous run did not finish. The checkpoint is deleted only when every group has committed successfully.

The checkpoint is tied to the current HEAD commit and source file contents. If you commit new changes or edit the source locale between runs, the checkpoint is discarded and the run starts fresh.

Use `--no-resume` to force a full restart regardless of any saved checkpoint.

---

## Security model

The agent runs against your real filesystem and your git config, so the tool was built with the principle of least privilege:

- **No shell access.** The agent has no `Bash`, `Exec`, or `Shell` tool. It cannot run arbitrary commands.
- **No raw file writes.** Locale JSON is written only through the `commit_bundle` MCP tool, which runs a server-side placeholder structure check before persisting. Updates that lose or break a placeholder are rejected.
- **No file reads.** The agent has no file-read tool at all. Everything it needs (source text, placeholders, domain, per-locale rules) is embedded in the per-group prompt by the deterministic pre-flight. It cannot read arbitrary files in your repo.
- **Atomic writes.** Each locale file is written via `tmp + rename`, so a crash mid-write leaves the original intact.
- **Git diff is the source of truth.** Deterministic pre-flight (not the AI) decides which keys to translate. The agent can only act on the queue it is handed.
- **Dry-run available.** `--dry-run` runs every model call and validator but skips disk writes, so you can preview the full report before applying.

---

## Troubleshooting

| Symptom | Where to look |
|---|---|
| Translations look wrong | Check `data/locale-rules.json` for the target locale — the agent relies on those rules. |
| `commit_bundle` keeps rejecting | A `{{placeholder}}` was lost during translation. Inspect the source file and the rejection reason. |
| Unexpected work queue | The queue size is printed to stderr at the end of pre-flight, before the agent loop starts. |
| Provider not selected | Confirm the correct key is exported. More than one configured provider (both API keys, or a key plus `CLAUDE_CODE_USE_BEDROCK=1`) triggers the interactive choice prompt. |
| Exit code 3 / `FAILED (not translated)` section | One or more key groups never committed after two attempts (agent stall, SDK error, timeout). The checkpoint is kept — re-run the agent to retry only the failed groups. |
| Exit code 4 / `STOPPED EARLY` | A problem outside the script that retrying cannot fix: login/credentials, billing/quota, or model configuration. Follow the printed hint (e.g. renew the AWS login), then re-run the same command — progress is checkpointed. See [Failure reasons](#failure-reasons). |
| Exit code 129 / 130 / 143 | The run was stopped from outside (terminal closed / Ctrl-C / terminated by CI, a container runtime or `kill`). Re-run the same command to continue. |
| `Agent finished without emitting a report` (exit code 2) | The report is built by the CLI after the agent loop, so this indicates an internal error in the run itself, not a stalled group (per-group failures exit with code 3 instead). Check stderr for errors from `commit_bundle` or the report step, and re-run — progress is checkpointed. |
| Agent stalls or emits nothing (Anthropic) | Set `DEBUG_TRACE=1` to stream the Claude Agent SDK's debug output to stderr (prefixed `[sdk]`) and see what the CLI subprocess is doing. |
| Bedrock model errors | On Bedrock, `--model` / `ANTHROPIC_MODEL` must be a Bedrock model or inference-profile id (e.g. `us.anthropic.claude-sonnet-4-5-20250929-v1:0`), and AWS credentials plus `AWS_REGION` must be set. |
| Report shows `(web search failed)` on every locale | Web validation calls the Anthropic Messages API directly and needs `ANTHROPIC_API_KEY` — Bedrock-only credentials cannot authenticate it. Set the key alongside your Bedrock config, or pass `--no-web-validate`. Translations themselves are unaffected. |
| Checkpoint not resuming | HEAD SHA or a source file changed since the last run — the stale checkpoint is deleted automatically and a fresh run begins. |
| Run starts over unexpectedly | Check if `--no-resume` or `--dry-run` is set; both skip checkpoint loading. |

---

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for project layout, architecture, dev workflow, and how to extend the pipeline.
