# translations-agent — Developer Guide

This repo builds a CLI tool (`translations-agent`) that runs *inside another git repo* and automates localization updates. It is **not** a general coding agent. All behaviour is deterministic pre-flight + an AI-driven loop that processes one key group per agent call.

---

## Architecture in one breath

A Node CLI does deterministic pre-flight (scan → git-diff → flatten work queue → build glossary → load/save checkpoint), then drives an outer loop in `index.ts`. For each key group, it calls `handlers.nextKeyGroup()` directly, then spawns a fresh AI agent call with only `commit_bundle` available. The agent translates all target locales for that group in one reasoning turn and calls `commit_bundle` once. After all groups are processed, `index.ts` calls `handlers.emitReport()` directly. The agent never sees `next_key_group` or `emit_report`; it only calls `commit_bundle`.

---

## Where things live

### agent/
| File | Purpose |
|---|---|
| [agent/index.ts](agent/index.ts) | CLI entry: flag parsing, permission prompt, pre-flight, glossary build (`--glossary`), checkpoint load/save, per-group agent loop shared by all providers (glossary bypass, then `runGroupWithRetry` for retry and failed-group tracking), `runAnthropicGroup`, token ledger update, HTML report write, exit (code 3 on failed groups, 4 when a fatal outside failure stops the run early), signal handlers (SIGINT/SIGTERM/SIGHUP print progress and record `lastStop`) |
| [agent/group-runner.ts](agent/group-runner.ts) | `runGroupWithRetry()` — provider-agnostic per-group retry (`GROUP_MAX_ATTEMPTS = 2`) that decides success from `committedGroups`; `GroupRunOutcome`/`TokenUsage` types returned by each provider's runner |
| [agent/tools.ts](agent/tools.ts) | Re-export shim — delegates to `tools-openai.ts` or `tools-anthropic.ts` |
| [agent/tools-core.ts](agent/tools-core.ts) | Shared MCP handler logic (`makeHandlers(deps)`), all type definitions (`Task`, `Update`, `ReportStats`, HTML report types); `ServerDeps` includes `glossary?: GlossaryEntry[]` and `resolvedFromGlossary?: Set<string>` for the glossary bypass fast path |
| [agent/tools-openai.ts](agent/tools-openai.ts) | `buildOpenAITools(deps)` → `{tools, toolNames, handlers, commitTool}` — wraps handlers as `@openai/agents` `tool()` objects; `index.ts` passes only `commitTool` to the agent. Also `makeGroupAgent()` — builds the per-group `Agent` with `toolUseBehavior: {stopAtToolNames: ["commit_bundle"]}` so the run terminates at the commit instead of exhausting `maxTurns` — and `runOpenAIGroup()`, which runs one group and returns a `GroupRunOutcome` (never throws; 30s stall timeout aborts the request) |
| [agent/tools-anthropic.ts](agent/tools-anthropic.ts) | `buildAnthropicServer(deps)` → `{server, makeServer, toolNames, handlers}` — `makeServer()` creates a fresh `createSdkMcpServer()` instance per `query()` session (an instance can only be attached to one transport at a time); `index.ts` restricts `allowedTools` to `commit_bundle` only |
| [agent/system-prompt.ts](agent/system-prompt.ts) | `buildGroupSystemPrompt(ctx)` — per-group prompt (role + task instruction + placement + safety); `buildSystemPrompt(ctx)` — legacy full-loop prompt (not currently used) |
| [agent/repository.ts](agent/repository.ts) | Scans repo for locale bundles (directories containing source-locale JSON) |
| [agent/git.ts](agent/git.ts) | `detectChangedKeys()` — compares HEAD vs. working tree via `simple-git`; `ensureCleanGitState()`, `getHeadSha()`, `isGitRepo()` |
| [agent/work-queue.ts](agent/work-queue.ts) | `buildWorkQueue()` — cartesian product of (changed keys × target locales) with placement inference and pre-computed normalization/classification |
| [agent/target-locale.ts](agent/target-locale.ts) | `--target-locale` support: `selectTargetLocale(bundles, code)` narrows every bundle to that one locale file (others untouched, bundles without it skipped); `findMissingKeys(bundle, target)` lists source keys the target lacks or has empty (locale-wrapper aware); `mergeChangedKeys()` unions them with the git-diff changes |
| [agent/locale-writer.ts](agent/locale-writer.ts) | Atomic JSON merge + temp-file rename. **The only code that writes locale files.** |
| [agent/html-report.ts](agent/html-report.ts) | `writeHtmlReport(root, report)` — generates and writes a self-contained HTML report to `reports/translation-report-YYYYMMDD-HHMMSS.html` |
| [agent/web-search-batch.ts](agent/web-search-batch.ts) | `runBatchWebSearch(queries, webSearchByTaskId)` — fires OpenAI web search for all locales in a group simultaneously; populates the `webSearchByTaskId` map used by the HTML report |

### lib/ — pure functions, no AI calls, easy to unit-test
| File | Key exports |
|---|---|
| [lib/flatten-json.ts](lib/flatten-json.ts) | `flatten(obj)` → `FlatEntry[]`, `setDeep(target, keyPath, value)`, `getDeep(source, keyPath)` |
| [lib/placeholders.ts](lib/placeholders.ts) | `maskPlaceholders(text)`, `unmaskPlaceholders(masked, ph[])`, `comparePlaceholders(src, tgt)` |
| [lib/glossary.ts](lib/glossary.ts) | `buildGlossary(sources, sourceLocale)`, `findMatches(glossary, text, targetLocale)`, `findExactMatch(glossary, text, targetLocale)` |
| [lib/domain-classifier.ts](lib/domain-classifier.ts) | `classifyDomain(text)` → `{domain, confidence, hits}` |
| [lib/confidence-scorer.ts](lib/confidence-scorer.ts) | `scoreConfidence({webScore?, localeScore, structureScore})` → `{total, tier, components}` |
| [lib/locale-validator.ts](lib/locale-validator.ts) | `validateLocale(translation, locale)` → `{issues[], score}` |
| [lib/trace.ts](lib/trace.ts) | `TraceRegistry` — issues and verifies pipeline step tokens (reserved for future use) |
| [lib/checkpoint.ts](lib/checkpoint.ts) | `loadCheckpoint`, `saveCheckpoint`, `deleteCheckpoint`, `isCheckpointValid`, `filterCompletedTasks`, `digestContents` — crash-resume state stored at `.translations-agent/state.json`; completed groups record their locales; optional `lastStop` records why the previous run stopped |
| [lib/failure-classifier.ts](lib/failure-classifier.ts) | `classifyFailure(RunFailure)` → `{category, label, source, fatal, hint}`; `formatFailure()` — turns a provider error (HTTP status, provider code, Claude SDK error type, message) into a console reason such as `LOGIN / CREDENTIALS (outside the script): …` |

### Other directories
| Path | Purpose |
|---|---|
| [prompts/](prompts/) | Markdown templates composed into the system prompt: `role.md`, `loop.md`, `pipeline.md`, `placement.md`, `safety.md`. Only `role.md`, `placement.md`, `safety.md` are used by the current `buildGroupSystemPrompt`. |
| [data/locale-rules.json](data/locale-rules.json) | Static per-locale rules (formality, spelling, anti-patterns) + per-placement constraints |
| [scripts/](scripts/) | `smoke-preflight.ts` (pre-flight pipeline test), `smoke-mcp.ts` (MCP handler test), `copy-assets.mjs` (build asset copy) |
| [fixtures/sample-repo/](fixtures/sample-repo/) | Minimal git repo with locale files — used by smoke tests and integration tests |
| [docs/](docs/) | Postmortems and design notes (e.g. `postmortem-alternating-group-stall.md` — the shared-MCP-server bug behind invariant 8) |
| [test/lib/](test/lib/) | Unit tests for all `lib/` modules (`confidence-scorer`, `domain-classifier`, `flatten-json`, `glossary`, `locale-validator`, `placeholders`, `trace`) |
| [test/integration/](test/integration/) | Integration tests, incl. `cli-failure-reasons.test.ts` — spawns the real CLI against a local fake API (OpenAI, Anthropic, Bedrock error responses) and checks early stop, exit codes and signal handling; no external traffic |

---

## Handler interface vs. MCP tools

All three handlers live in `tools-core.ts` via `makeHandlers(deps)`. How they are exposed differs by execution path:

| Handler | Exposed to agent as MCP tool? | Who calls it |
|---|---|---|
| `nextKeyGroup()` | No | `index.ts` outer loop (directly) |
| `commitBundle({bundleId, updates})` | **Yes** — the only tool the agent sees | AI agent (via `commit_bundle` MCP call) |
| `emitReport()` | No | `index.ts` after the loop ends |

The MCP server (`createSdkMcpServer`) and `allTools` array in the provider builders contain all three tool definitions, but `index.ts` restricts the agent to `commit_bundle` only:
- **OpenAI**: passes `commitTool` (not `allTools`) when constructing the `Agent`
- **Anthropic**: sets `allowedTools: ["mcp__localizer__commit_bundle"]` in `query()`

**`Update` shape** (element of `commit_bundle.updates`):
```typescript
{ targetLocale: string; keyPath: string; value: string; needsReview: boolean; failureReason?: string }
```

---

## Key invariants

1. **No raw writes.** The agent has no Write/Edit tool for locale JSON. All persistence goes through `commit_bundle`, which runs server-side placeholder structure checks and locale validation before writing. This is the only code path that can corrupt locale files — keep its parser strict.
2. **Pre-flight materialises the work queue.** `index.ts` drives the outer loop and calls `handlers.nextKeyGroup()` directly — there is no nested loop inside the agent.
3. **Confidence < 0.85** → server writes best-effort translation AND a sibling `<key>__needsReview: true`. Never silently drop a key.
4. **Multi-bundle.** Each directory containing a source-locale file is an independent bundle. Bundles are computed in `repository.ts`.
5. **Source locale priority:** `en.json` > `en-US.json` > first English-looking file > `--source-locale` override.
6. **Fresh agent per key group.** One `run()` (OpenAI) or `query()` (Anthropic) per key group; `maxTurns: 5`. No context leaks between groups.
7. **Checkpoint invalidation.** If the HEAD SHA or any source file digest changes between runs, the saved checkpoint is discarded and the run starts fresh.
8. **Fresh MCP server per Anthropic session.** Never share one in-process MCP server instance across `query()` calls — each session gets its own via `makeServer()`. A shared instance lets a previous session's deferred teardown detach the server from the current session's transport and silently drop MCP responses. See [docs/postmortem-alternating-group-stall.md](docs/postmortem-alternating-group-stall.md).
9. **Update keyPaths are canonicalized against the current group.** `commit_bundle` maps agent-sent keyPaths that provably refer to the current group (locale-wrapper swap `en.x` → `da.x`, or a prepended target locale) back to `group.keyPath`, and rejects the rest. Everything keyed on the exact keyPath — HTML report cards, `committedGroups`, the checkpoint — depends on this; before it existed, a model that rewrote the wrapper prefix per locale produced reports missing keys, double-committed groups, and poisoned checkpoints (see `test/integration/commit-keypath-canonicalization.test.ts`).
10. **No silent group skips (all providers).** `committedGroups` (fed by the server-side `onGroupCommitted` callback) is the source of truth for group success — never the agent's output. Every provider's group runner returns a `GroupRunOutcome` instead of throwing, and `index.ts` feeds each group through the shared `runGroupWithRetry` (`agent/group-runner.ts`): a group that fails to commit is retried once (`GROUP_MAX_ATTEMPTS = 2`); if it still fails it lands in the `FAILED (not translated)` report section, the checkpoint is kept, and the process exits with code 3. Don't add provider-specific retry/failure logic to the loop — put provider differences in the runner (see `test/integration/group-retry.test.ts`, `openai-group-failure.test.ts`).
11. **Every stop says why.** Runners report failures as `RunFailure` (message plus any HTTP status / provider code / Claude SDK error type); `runGroupWithRetry` classifies them (`lib/failure-classifier.ts`). Fatal categories (login, billing, configuration) are not retried and stop the whole run (exit 4) — every later group would fail the same way. Temporary outside problems (rate limit, provider error, network) wait before the retry. Signals (SIGINT/SIGTERM/SIGHUP) print progress and exit 130/143/129. Each stop records `lastStop` in the checkpoint, and the next run prints it before resuming. Note `@openai/agents` installs a SIGTERM handler that exits **0** when it is the only listener — ours must stay registered.

---

## Provider details

### OpenAI (`@openai/agents`)
- Builder: `buildOpenAITools(deps)` → `{tools, toolNames, handlers, commitTool}`
- Each tool: `tool({name, description, parameters: ZodSchema, execute})`
- Nullable optional fields in Zod schemas — GPT may send `null` for optional args
- Per-group execution: `runOpenAIGroup()` (in `tools-openai.ts`) — `makeGroupAgent({model, systemPrompt, commitTool})` then `run(agent, prompt, {stream: true, maxTurns: 5, signal})`
- Failure handling: model/network errors and `Max turns exceeded` are returned as `failure`, never thrown. A 30s wait for the next stream event is a stall: the runner releases the stream reader, then aborts the request. Abort **only** on a stall, and only after `releaseLock()` — `@openai/agents` 0.0.11 cancels the result stream from an async abort listener, and that cancel throws (as an uncaught exception that kills the process) if the stream is still locked or already errored
- The agent sets `toolUseBehavior: {stopAtToolNames: ["commit_bundle"]}` — the run ends at the commit itself. Without it, the system prompt's "no text after commit" instruction makes the model emit empty turns, and the SDK (which only terminates on a non-empty final text message) loops to `Max turns (5) exceeded` (see `test/integration/openai-run-termination.test.ts`)
- Default model: `gpt-4o-mini`

### Anthropic (`@anthropic-ai/claude-agent-sdk`)
- Builder: `buildAnthropicServer(deps)` → `{server, makeServer, toolNames, handlers}`
- Tool names are prefixed `mcp__localizer__*` in the `toolNames` array
- Per-group execution: `query({prompt, options: {model, systemPrompt, mcpServers: {localizer: makeServer()}, allowedTools: ["mcp__localizer__commit_bundle"], maxTurns: 5, abortController}})` — fresh MCP server instance per session (invariant 8); a per-session `AbortController` is aborted on every exit path to kill the CLI subprocess deterministically
- Per-turn timeout: 30s before `commit_bundle`, 8s after (the SDK often stalls waiting for a closing assistant message once the commit has landed). A pre-commit timeout is a failure, not a skip — the outer loop retries the group once, then records it as failed (invariant 10)
- Provider errors do not throw: the bundled CLI emits a synthetic assistant message with a typed `error` (`authentication_failed`, `billing_error`, `rate_limit`, `server_error`, `invalid_request`) and then a result with `is_error: true`. `failureFromSdkMessage()` (in `tools-anthropic.ts`) reads only those SDK-flagged messages — never the model's own text
- The CLI also retries failed API calls itself (default 10, with backoff, including 401s) without reporting anything to the stream, so an expired login used to surface as a 30s turn timeout. `runAnthropicGroup` sets `CLAUDE_CODE_MAX_RETRIES=2` for the subprocess unless the user set it
- Default model: `claude-opus-4-7`
- Model resolution precedence: `--model` > `ANTHROPIC_MODEL` env var > default

### Anthropic via Amazon Bedrock
- Selected by `CLAUDE_CODE_USE_BEDROCK=1` (no `ANTHROPIC_API_KEY` needed) — the SDK authenticates through the standard AWS credential chain (env vars, shared profile, SSO); `AWS_REGION` must be set
- The model must be a Bedrock model / inference-profile id, not a bare Anthropic alias
- Default model: `us.anthropic.claude-sonnet-4-5-20250929-v1:0`
- Runs the same Anthropic code path (`runAnthropicGroup`); only auth and model id differ

Both providers share `makeHandlers(deps)` from `tools-core.ts`.

---

## System prompt composition

`buildGroupSystemPrompt(ctx)` in [agent/system-prompt.ts](agent/system-prompt.ts) is the active function used for each per-group agent call. It composes:

1. `prompts/role.md` — agent identity and constraints
2. Inline task instruction: translate all locales in the received group, call `commit_bundle` once, then stop
3. `prompts/placement.md` — per-placement word/length constraints (button ≤3 words, error = one sentence, etc.)
4. `prompts/safety.md` — non-negotiable invariants

`buildSystemPrompt(ctx)` (also in `system-prompt.ts`) is a legacy full-loop variant that includes `prompts/loop.md` and `prompts/pipeline.md`. It is retained but not called by `index.ts` in the current architecture.

---

## Checkpoint / resume

On each non-dry-run, non-`--no-resume` run:
1. `index.ts` saves a checkpoint to `.translations-agent/state.json` before the agent loop starts. The checkpoint records the current HEAD SHA, a SHA-256 digest of each source file (all scanned bundles, even on a `--target-locale` run, so runs for different locales share one valid checkpoint), and a list of completed `{bundleId, keyPath, locales}` groups. `locales` is what the commit covered; entries from older checkpoints lack it and cover every locale.
2. After each successful `commit_bundle`, the `onGroupCommitted` callback appends the group to the checkpoint and re-saves it.
3. On the next run, if the checkpoint HEAD SHA and source digests still match, completed tasks are filtered out per (key, locale) by `filterCompletedTasks()` — a key completed by a `--target-locale fr` run is still translated for `de` (see `test/integration/cli-target-locale.test.ts`).
4. The checkpoint is deleted only when every group committed successfully. If any groups failed (exit code 3), it is kept so the next run retries just the failed groups. On a stale checkpoint (source changed), it is replaced.
5. `--no-resume` skips loading the checkpoint. Progress is still saved unless `--dry-run` is also set.

---

## Confidence tiers

Computed by `scoreConfidence()`. Weighting strategy:
- **Web enabled:** `web×0.45 + locale×0.4 + structure×0.15`
- **Web disabled:** `locale×0.4 + structure×0.15` renormalised to 1.0 (`locale×0.727 + structure×0.273`)

| Tier | Score | Behaviour |
|---|---|---|
| `auto` | > 0.95 | Write directly |
| `optional` | ≥ 0.85 | Write, no flag |
| `escalate` | ≥ 0.70 | Write + `__needsReview: true` |
| `mandatory` | < 0.70 | Write + `__needsReview: true` |

---

## Locale validator checks

`validateLocale(translation, locale)` in `lib/locale-validator.ts`:
- **de:** Sie-form only (no du/dich/dir), ß per orthography, avoid English loanwords
- **nl:** u-form (no je/jij), ij digraph (no bare y), avoid Anglicisms
- **es:** inverted punctuation ¿¡, no voseo, avoid Latin American vocabulary
- **it:** formal Lei-form (no tu-forms)
- **da/fi/sv:** ASCII substitutions for locale-specific special characters (high-confidence cases)

Score = `1.0 − (issues.length × 0.15)`, floored at 0.

---

## Build & dev commands

```bash
npm install               # install dependencies (Node ≥ 20 required)
npm run dev               # run via tsx, no build step
npm run build             # tsc → dist/ + copy-assets.mjs mirrors data/ and prompts/
npm run typecheck         # type-check without emitting
npm test                  # node --test --import tsx/esm test/**/*.test.ts

# Smoke tests (run from repo root):
npx tsx scripts/smoke-preflight.ts [path-to-target-repo]
npx tsx scripts/smoke-mcp.ts
```

Development entry point: `npx tsx agent/index.ts`
Production binary (after build): `translations-agent`

### Container (Podman / Docker)

A `Dockerfile` and `docker-compose.yml` are included. The image is multi-stage (Debian slim): the builder stage compiles TypeScript; the runner stage installs production deps only and adds `git` for `simple-git`.

```bash
# Build the image (one-time, from the repo root)
podman build -t translations-agent .

# Run against a target repo (replace path and key)
podman run --rm \
  -v /path/to/your-app:/repo \
  -e ANTHROPIC_API_KEY=sk-ant-your-key-here \
  translations-agent --yes

# Or with podman-compose (set REPO to the absolute path of the target repo)
REPO=/path/to/your-app podman-compose run --rm agent --yes
```

`--yes` is required — the interactive permission prompt cannot be answered inside a container.

---

## Environment variables

| Variable | Effect |
|---|---|
| `OPENAI_API_KEY` | Selects OpenAI provider (default model: `gpt-4o-mini`). |
| `ANTHROPIC_API_KEY` | Selects Anthropic provider (default model: `claude-opus-4-7`). |
| `CLAUDE_CODE_USE_BEDROCK=1` | Selects the Anthropic provider via Amazon Bedrock — authenticates with AWS credentials + `AWS_REGION` instead of an API key (default model: `us.anthropic.claude-sonnet-4-5-20250929-v1:0`). |
| `ANTHROPIC_MODEL` | Model override for the Anthropic provider. Precedence: `--model` > `ANTHROPIC_MODEL` > default. On Bedrock, must be a Bedrock model / inference-profile id. |
| `DEBUG_TRACE=1` | Anthropic path: passes `--debug` to the Claude CLI subprocess and streams its stderr back, prefixed `[sdk]`. |
| `CLAUDE_CODE_MAX_RETRIES` | Anthropic path: how often the Claude CLI subprocess retries a failed API call itself. Defaults to `2` here (the CLI's own default is 10) so provider errors surface quickly; our retry loop handles waiting. |

If more than one provider is configured (both API keys, or an OpenAI key plus Bedrock), the CLI prompts for a choice at startup. Copy `.env.example` → `.env` and set one key.

---

## Debugging tips

| Symptom | Where to look |
|---|---|
| Wrong translations | Check what locale rules `commit_bundle` applied — rules come from `data/locale-rules.json` keyed by target locale |
| Agent only calls commit_bundle | Expected — `next_key_group` and `emit_report` are called directly by `index.ts`, not by the agent |
| `commit_bundle` rejects everything | Server-side placeholder check is failing — a `{{var}}` was lost during translation |
| Unexpected work queue | Work queue is printed to stdout at pre-flight end before the agent loop starts — inspect it there |
| Provider not selected | Confirm the correct key is exported; more than one configured provider (both keys, or a key plus `CLAUDE_CODE_USE_BEDROCK=1`) triggers the interactive choice prompt |
| Exit code 3 / `FAILED (not translated)` section | One or more key groups never committed after `GROUP_MAX_ATTEMPTS` attempts. Checkpoint is kept — re-run to retry only those groups. Set `DEBUG_TRACE=1` to see what the session was doing |
| Exit code 4 / `STOPPED EARLY` | A fatal outside failure (login, billing, configuration) — see invariant 11. If a failure is mis-categorised, the patterns live in `lib/failure-classifier.ts` (add a case to `test/lib/failure-classifier.test.ts`) |
| Exit code 129 / 130 / 143 | Stopped by SIGHUP / SIGINT / SIGTERM; the next run prints the recorded reason before resuming |
| Agent stalls / emits nothing (Anthropic) | Set `DEBUG_TRACE=1` for SDK stderr traces. If groups fail in an alternating pattern, an MCP server instance is being shared across sessions — see [docs/postmortem-alternating-group-stall.md](docs/postmortem-alternating-group-stall.md) |
| Checkpoint not resuming | HEAD SHA or source file contents changed since last run — checkpoint is discarded automatically |
| `Agent finished without emitting a report` | `finalReport` was never set; check for errors in `commit_bundle` calls or agent `maxTurns` exhaustion |

---

## What this tool will NOT do

- Modify application code, refactor, or rename keys.
- Translate from a non-source locale.
- Delete existing keys.
- Re-translate keys whose values did not change. (`--target-locale` also fills keys the target file is *missing* or has empty — it never overwrites an existing translation whose source is unchanged.)
- Stay interactive — it exits after one run by design.
