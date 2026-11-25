# translations-agent

A CLI that keeps your app's JSON translation files in sync. Point it at a git repository that contains locale files (`en.json`, `fr.json`, …): it finds the source keys you added or changed, translates them with an AI model, and writes the results into the right files. It can also fill in a whole new language.

It never modifies application code, never deletes keys, and never overwrites a translation whose source text hasn't changed.

**Contents**

1. [Setup](#setup)
2. [How to use the agent](#how-to-use-the-agent): what gets translated, common tasks, all options, environment variables, exit codes
3. [When a run stops: failures and resuming](#when-a-run-stops-failures-and-resuming)
4. [Output and review](#output-and-review)
5. [Providers](#providers)
6. [What it does (and what it doesn't)](#what-it-does-and-what-it-doesnt)
7. [Security model](#security-model)
8. [Troubleshooting](#troubleshooting)

---

## Setup

Choose one of the two ways to run it.

### Option A: container (no Node needed)

Build the image once:

```bash
git clone git@github.com:logikcull/translation-agent
cd translation-agent
podman build -t translations-agent .      # or: docker build -t translations-agent .
```

Then run it against your app by mounting the app's repository at `/repo`:

```bash
podman run --rm \
  -v /path/to/your-app:/repo \
  -e ANTHROPIC_API_KEY=sk-ant-your-key-here \
  translations-agent --yes
```

- `--yes` is required: a container cannot answer the confirmation prompt. Put any other options after it, e.g. `translations-agent --yes --target-locale fr`.
- For OpenAI, pass `-e OPENAI_API_KEY=…` instead.
- For Amazon Bedrock, pass `-e CLAUDE_CODE_USE_BEDROCK=1 -e AWS_REGION=<region>` plus AWS credentials: either `-e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY -e AWS_SESSION_TOKEN`, or mount your AWS config with `-v ~/.aws:/root/.aws:ro -e AWS_PROFILE=<profile>`.
- Configure **only one** provider. If OpenAI and Anthropic/Bedrock are both configured, the agent asks which to use, even with `--yes`, and a container cannot answer.

### Option B: Node (version 20 or later)

```bash
git clone git@github.com:logikcull/translation-agent
cd translation-agent
npm install
cp .env.example .env              # then set ONE provider in .env
npm run dev -- --root /path/to/your-app
```

The `.env` file is read from the folder you run the command in, so run it from the `translation-agent` folder and point `--root` at your app.

To get a `translations-agent` command you can run from anywhere, run `npm run build && npm link`. In that case provide the key through your shell (e.g. `export ANTHROPIC_API_KEY=…`) or through a `.env` file in the folder you run it from.

Without `--yes`, the agent lists the access it needs (read the repository, write locale files) and asks `Continue? (y/N)` before starting.

> **In the examples below**, `translations-agent …` stands for whichever way you run it: `npm run dev -- --root /path/to/your-app …` (Option B) or `podman run … translations-agent --yes …` (Option A).

---

## How to use the agent

### What gets translated

- **Where it looks.** JSON files inside folders named `locales`, `i18n`, `translations` or `messages`, at any depth. Each folder that holds a source-language file plus at least one other locale file is a *bundle*. The source file is picked as `en.json`, then `en-US.json`, then any English-looking file (override with `--source-locale`). Every other file in the folder is a target locale (`de.json`, `fr.json`, …).
- **Normal run.** The agent compares the source file in your working copy with the **last commit** (`HEAD`), and translates every key you added or changed into every target locale file of that bundle. A source file that has never been committed counts as entirely new: all of its keys are translated.
- **`--target-locale fr` run.** The agent works on `fr.json` only, and translates every key that `fr.json` is missing (or has as an empty string), plus any keys you changed in the source file. Every other locale file is left untouched. Use this to add a new language.
- Keys are never deleted, and an existing translation is never overwritten unless its source text changed.

### Common tasks

#### Translate keys you added or changed

1. Edit the source file, e.g. `locales/en.json`. **Don't commit yet**: the agent finds your changes by comparing your working copy with the last commit, so edits that are already committed are not seen.
2. Run `translations-agent`.
3. Review the result (see [Output and review](#output-and-review)), then commit the source and locale files together.

#### Add a new language

1. Next to the source file, create the new locale file containing just `{}`, e.g. `locales/fr.json`.
2. Run `translations-agent --target-locale fr`. Don't use `--dry-run` for this: a dry run writes nothing and saves no progress.

Large files take a long time (one AI call per key, so thousands of keys means thousands of calls). Progress is saved after every key: if the run stops for any reason, run the **same command** again and it continues where it left off. Add one language at a time (`--target-locale fr`, then `--target-locale de`); progress saved for one language never causes keys to be skipped for another.

#### Preview without changing anything

```bash
translations-agent --dry-run
```

Runs the whole pipeline, including the AI calls, and prints the report, but writes nothing. A dry run also saves **no progress**, so if it is interrupted it starts over. Keep previews small.

#### Continue after a run stopped

Run the **same command** again. The agent first says why the previous run did not finish, then skips the keys that were already done. Until the run has finished, don't commit or edit the source file: the saved progress is tied to the current commit and source file, and is discarded if either changes.

#### Run in CI or from a script

```bash
translations-agent --yes --json > translation-report.json
```

Use the [exit code](#exit-codes) to decide what happens next: `0` means everything was translated, `3` means some keys failed, and `4` means the run stopped early because of a login, billing or model-configuration problem.

### All options

**Choose what to translate**

| Option | What it does |
|---|---|
| `--target-locale <code>` | Translate into this one locale only (e.g. `fr`). Every other locale file is left untouched, and bundles without that file are skipped. Translates every key that file is missing or has empty, plus keys changed in the source file. See [Add a new language](#add-a-new-language). |
| `--source-locale <code>` | Use this locale as the source language instead of auto-detecting it (e.g. `en-US`). |
| `--root <path>` | The repository to work on. Default: the current folder. |
| `--glossary` | Build a glossary from your existing translations first. A key whose source text has a known, consistent translation in every target locale is written directly, without an AI call. |

**Control the run**

| Option | What it does |
|---|---|
| `--yes`, `-y` | Start without asking for confirmation. Required in containers, CI and scripts. |
| `--dry-run` | Do everything except write files. Prints the full report. Saves no progress, so an interrupted dry run starts over (the agent warns about this at startup). |
| `--no-resume` | Ignore saved progress and start from the beginning. Progress is still saved for the next run. |
| `--model <name>` | Use a specific model instead of the provider's default (see [Providers](#providers)). On Bedrock this must be a Bedrock model or inference-profile id. |

**Output**

| Option | What it does |
|---|---|
| `--json` | Print the final report as one JSON object on stdout; progress messages go to stderr. |
| `--no-html-report` | Don't write the HTML report (by default each run writes `reports/translation-report-YYYYMMDD-HHMMSS.html`). |
| `--no-web-validate` | Skip the web search step. By default, after translating, the agent searches the web for each translation and attaches the evidence to the report for reviewers. It does not change any translation or score. |
| `--help`, `-h` | Print the list of options. |

### Environment variables

Set these in `.env` (Option B) or pass them with `-e` (Option A). Configure only one provider.

| Variable | What it does |
|---|---|
| `OPENAI_API_KEY` | Use OpenAI. Default model: `gpt-4o-mini`. |
| `ANTHROPIC_API_KEY` | Use Anthropic. Default model: `claude-opus-4-7`. Also used by web validation when you run on Bedrock. |
| `CLAUDE_CODE_USE_BEDROCK=1` | Use Anthropic models through Amazon Bedrock, authenticated with AWS credentials. Default model: `us.anthropic.claude-sonnet-4-5-20250929-v1:0`. |
| `AWS_REGION` and AWS credentials | Required with Bedrock. Credentials come from the standard AWS chain: `AWS_PROFILE` (including SSO), or `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / `AWS_SESSION_TOKEN`. |
| `ANTHROPIC_MODEL` | Model for Anthropic or Bedrock when `--model` is not given. |
| `DEBUG_TRACE=1` | Anthropic or Bedrock: print the Claude SDK's debug output (lines prefixed `[sdk]`). |
| `CLAUDE_CODE_MAX_RETRIES` | Anthropic or Bedrock: how often the SDK retries a failed call before the agent sees the error. Default here: `2`. |

### Exit codes

| Code | Meaning | What to do |
|---|---|---|
| `0` | Finished. Every key was translated, or there was nothing to translate. | Review and commit. |
| `1` | Could not run: not a git repository, invalid JSON in a locale file, unknown or missing `--target-locale` value, no provider configured, or a crash. | Read the printed message. |
| `2` | Internal error: the run produced no report. | Re-run; progress is saved. |
| `3` | Finished, but some keys failed. They are listed under `FAILED (not translated)`. | Re-run the same command to retry only those keys. |
| `4` | Stopped early: a login, billing or model-configuration problem that retrying cannot fix. | Follow the printed hint (e.g. renew your AWS login), then re-run the same command. |
| `129` / `130` / `143` | Stopped from outside: terminal closed / Ctrl-C / terminated (CI or container timeout, `kill`). | Re-run the same command to continue. |

### Files the agent writes in your repository

| Path | What it is |
|---|---|
| Your locale files | The translations. |
| `.translations-agent/state.json` | Saved progress. Deleted when a run finishes with every key done. |
| `.translations-agent-usage.json` | Token usage totals across runs. |
| `reports/translation-report-*.html` | One report per run (unless `--no-html-report`). |

You will usually want to add the last three to your `.gitignore`.

---

## When a run stops: failures and resuming

### Saved progress

Every run except a dry run saves its progress to `.translations-agent/state.json` after each key. If a run is interrupted, stops early or ends with failed keys, running the same command again continues where it left off: keys that are already done are skipped, and the agent first prints why the previous run did not finish.

Saved progress belongs to the current commit and source file contents. If you commit or edit the source file between runs, it is discarded and the next run starts fresh. Use `--no-resume` to start from the beginning on purpose.

### Failed keys

On every provider, each key is tried up to two times. A key that still fails is never silently dropped and never crashes the run. Instead the run:

- lists it under `FAILED (not translated)` in the report (a `failedGroups` array in `--json` mode),
- keeps the saved progress, so the next run retries only the failed keys,
- exits with code `3`, so CI catches partial runs.

### Failure reasons

Every failure is printed with a category, and with whether it came from outside the script:

```
[group 812/6000] attempt 1/2 failed — LOGIN / CREDENTIALS (outside the script): API Error: 403 The security token included in the request is expired
```

| Category | Typical cause | What the run does |
|---|---|---|
| `LOGIN / CREDENTIALS` | Invalid API key, expired AWS/Bedrock session | **Stops early** (exit code `4`): every other key would fail the same way |
| `BILLING / QUOTA` | Out of credit, quota exhausted | **Stops early** (exit code `4`) |
| `CONFIGURATION` | Unknown model id, model not enabled for the account or region | **Stops early** (exit code `4`) |
| `RATE LIMIT` | Too many requests, Bedrock throttling | Waits 30s, then retries the key |
| `PROVIDER ERROR` | Provider overloaded or down | Waits 15s, then retries the key |
| `NETWORK` | Connection lost, DNS failure | Waits 10s, then retries the key |
| `NO RESPONSE` | No answer for 30s (could be either side) | Retries the key |
| `AGENT` | The model finished without saving a translation | Retries the key |

When the run stops early, it prints what happened, what to do (e.g. renew your AWS login), how many keys are saved and how many were not attempted, and that re-running the same command continues from there.

If the run is stopped from outside (Ctrl-C, a closed terminal, a CI or container timeout, `kill`), it prints the same progress summary before exiting. A hard kill, crash or power loss cannot be intercepted; in that case the next run says that the previous one ended unexpectedly, and when progress was last saved.

---

## Output and review

After a run, the agent prints a report with:

- the bundles it found, and the source and target locales,
- how many keys were translated automatically and how many were flagged for review,
- the files it updated,
- the review queue: keys written with a `__needsReview` flag, and why,
- failed keys (if any), with the reason,
- token usage for this run and across all runs.

**Review flags.** Each translation gets a confidence score. Below 0.85, the translation is still written, as a best-effort draft, together with a sibling key `<key>__needsReview: "true"`. After a run, search your locale files for `__needsReview`, fix or accept each translation, and delete the flag.

**HTML report.** Each run writes `reports/translation-report-YYYYMMDD-HHMMSS.html` (skip with `--no-html-report`). With web validation on, it also shows, per locale, the web searches made, the sources found and a summary of the evidence. Web validation gives reviewers real-world references; it never changes a translation, a score or a review flag. It runs as one batch after all translations are saved (`→ Running deferred web searches…`).

**JSON report.** With `--json`, the same data is printed to stdout as one JSON object, which is useful for PR bots and CI:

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

When keys failed, the object also has a `failedGroups` array. When the run stopped early, it has a `stoppedEarly` object with the `category`, `message` and `hint`.

---

## Providers

| Provider | How to select | Default model |
|---|---|---|
| OpenAI | Set `OPENAI_API_KEY` | `gpt-4o-mini` |
| Anthropic (direct API) | Set `ANTHROPIC_API_KEY` | `claude-opus-4-7` |
| Anthropic via Amazon Bedrock | Set `CLAUDE_CODE_USE_BEDROCK=1` plus AWS credentials and `AWS_REGION` | `us.anthropic.claude-sonnet-4-5-20250929-v1:0` |

The model is chosen in this order: `--model`, then `ANTHROPIC_MODEL` (Anthropic and Bedrock only), then the provider default.

If OpenAI and Anthropic/Bedrock are both configured, the agent asks which one to use at startup, even with `--yes`.

**Amazon Bedrock notes**

- No `ANTHROPIC_API_KEY` is needed for translation. Authentication uses the standard AWS credential chain (environment variables, shared profile or SSO).
- The model must be a Bedrock model or inference-profile id (e.g. `us.anthropic.claude-sonnet-4-5-20250929-v1:0`), not a bare Anthropic model name.
- An expired AWS session (common with SSO) stops the run with `LOGIN / CREDENTIALS`. Renew the login (e.g. `aws sso login`) and run the same command again; progress is kept.
- **Web validation is the one exception to "no API key needed".** It calls the Anthropic API directly, not Bedrock, so it needs `ANTHROPIC_API_KEY`. With Bedrock-only credentials, translations complete normally but the report shows `(web search failed)` for each locale. Either set `ANTHROPIC_API_KEY` as well (this does not trigger the provider question) or pass `--no-web-validate`.

---

## What it does (and what it doesn't)

**Does:**

- Finds keys added or changed in the source locale file since the last commit, or, with `--target-locale`, every key a locale file is missing.
- Translates each key into every target locale in the same folder (or only the `--target-locale`), handling all target locales of a key in a single AI call.
- Preserves placeholders (`{{var}}`, `{var}`, `${var}`, `%s`, `%d`), ICU plural/select syntax, HTML tags and escape sequences.
- Applies per-locale rules (formality, spelling, anti-patterns) from `data/locale-rules.json`.
- Scores each translation and flags low-confidence ones with `__needsReview` instead of dropping them.
- Optionally reuses existing translations through a glossary (`--glossary`).
- Saves progress after every key, and names the reason whenever a run stops.
- Writes files atomically (temporary file + rename), so a crash mid-write leaves the original file intact.

**Does not:**

- Modify application code, refactor or rename keys.
- Translate from a locale other than the source.
- Delete existing keys.
- Overwrite a translation whose source text did not change.
- Stay running: it exits after one run.

---

## Security model

The agent runs against your real files and git repository, so it is built on least privilege:

- **No shell access.** The AI has no tool to run commands.
- **No raw file writes.** Locale files are written only through the `commit_bundle` tool, which checks placeholders before saving and rejects translations that lose or break one.
- **No file reads.** The AI cannot read files. Everything it needs (source text, placeholders, locale rules) is put into its prompt by the CLI.
- **Atomic writes.** A crash mid-write leaves the original file intact.
- **The CLI decides what to translate**, not the AI: the git diff, or the missing keys with `--target-locale`. The AI can only act on the keys it is handed.
- **Dry run available.** `--dry-run` runs everything but writes nothing.

---

## Troubleshooting

| Symptom | What to check |
|---|---|
| `No translation changes detected` | The agent compares the source file with the last commit. If you already committed your edits, there is nothing to compare: run the agent before committing source changes. To fill in keys that are simply missing from a locale file, use `--target-locale <code>`. |
| A new language gets nothing | A normal run only translates source *changes*. Use `--target-locale <code>` (see [Add a new language](#add-a-new-language)). |
| `No "xx" locale file found` | Create `xx.json` (containing `{}`) next to the source file, or check the spelling; the message lists the locales that exist. |
| The run asks which provider to use, or waits forever in a container | More than one provider is configured. Remove all but one. |
| Exit code `4` / `STOPPED EARLY` | Login, billing or model configuration. Follow the printed hint, then re-run the same command. See [Failure reasons](#failure-reasons). |
| Exit code `3` / `FAILED (not translated)` | Some keys failed twice. Re-run the same command to retry only those. |
| Exit code `129` / `130` / `143` | Stopped from outside (terminal closed / Ctrl-C / terminated). Re-run the same command to continue. |
| Exit code `2` / `Agent finished without emitting a report` | Internal error in the run itself. Check the printed errors and re-run; progress is saved. |
| The run starts over instead of continuing | `--dry-run` and `--no-resume` both ignore saved progress, and committing or editing the source file between runs discards it. |
| `commit_bundle` keeps rejecting | A placeholder such as `{{name}}` was lost in translation. The rejection reason names it. |
| Translations look wrong | Check the rules for that locale in `data/locale-rules.json`. |
| Bedrock model errors (`CONFIGURATION`) | On Bedrock, `--model` / `ANTHROPIC_MODEL` must be a Bedrock model or inference-profile id, and `AWS_REGION` must be set. |
| Report shows `(web search failed)` on every locale | On Bedrock, web validation needs `ANTHROPIC_API_KEY`. Set it, or pass `--no-web-validate`. Translations are unaffected. |
| The agent seems stuck (Anthropic or Bedrock) | Set `DEBUG_TRACE=1` to see what the Claude SDK is doing. |

---

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for project layout, architecture, dev workflow, and how to extend the pipeline.
