#!/usr/bin/env node
import "dotenv/config";
import readline from "node:readline";
import path from "node:path";
import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { scanRepository } from "./repository.js";
import { ensureCleanGitState, detectChangedKeys, isGitRepo, getHeadSha } from "./git.js";
import { loadCheckpoint, saveCheckpoint, deleteCheckpoint, isCheckpointValid, digestContents, filterCompletedTasks, type Checkpoint } from "../lib/checkpoint.js";
import { selectTargetLocale, findMissingKeys, mergeChangedKeys } from "./target-locale.js";
import { buildWorkQueue } from "./work-queue.js";
import { buildGroupSystemPrompt } from "./system-prompt.js";
import { buildOpenAITools, runOpenAIGroup } from "./tools-openai.js";
import { buildAnthropicServer, failureFromSdkMessage } from "./tools-anthropic.js";
import { runGroupWithRetry, type GroupRunOutcome, type TokenUsage } from "./group-runner.js";
import { classifyFailure, formatFailure, type ClassifiedFailure, type RunFailure } from "../lib/failure-classifier.js";
import { writeHtmlReport } from "./html-report.js";
import type { HtmlWebSearchEvent, ReportStats, KeyGroupResponse } from "./tools-core.js";
import { buildGlossary, mergeWithSeed, findExactMatch, type GlossaryEntry } from "../lib/glossary.js";
import { runBatchWebSearch } from "./web-search-batch.js";
import { runAnthropicBatchWebSearch } from "./anthropic-web-search-batch.js";

// Resolved once at module load so both dev (tsx agent/index.ts) and prod
// (dist/agent/index.js) walk up to the correct asset root: repo-root in dev,
// dist/ in prod (where copy-assets.mjs mirrors data/ and prompts/).
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ── CLI ────────────────────────────────────────────────────────────────────────

type Provider = "openai" | "anthropic";

type Cli = {
  webValidate: boolean;
  sourceLocale?: string;
  root: string;
  model?: string;
  help: boolean;
  dryRun: boolean;
  yes: boolean;
  json: boolean;
  noResume: boolean;
  htmlReport: boolean;
  glossary: boolean;
  targetLocale?: string;
};

function parseArgs(argv: string[]): Cli {
  const cli: Cli = {
    webValidate: true,
    root: process.cwd(),
    help: false,
    dryRun: false,
    yes: false,
    json: false,
    noResume: false,
    htmlReport: true,
    glossary: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") cli.help = true;
    else if (a === "--no-web-validate") cli.webValidate = false;
    else if (a === "--source-locale") cli.sourceLocale = argv[++i];
    else if (a === "--root") cli.root = path.resolve(argv[++i] ?? process.cwd());
    else if (a === "--model") cli.model = argv[++i];
    else if (a === "--dry-run") cli.dryRun = true;
    else if (a === "--yes" || a === "-y") cli.yes = true;
    else if (a === "--json") cli.json = true;
    else if (a === "--no-resume") cli.noResume = true;
    else if (a === "--no-html-report") cli.htmlReport = false;
    else if (a === "--glossary") cli.glossary = true;
    else if (a === "--target-locale") {
      const value = argv[++i];
      if (!value || value.startsWith("-")) {
        console.error("ERROR: --target-locale needs a locale code, e.g. --target-locale fr");
        process.exit(1);
      }
      cli.targetLocale = value;
    }
  }
  return cli;
}

function printHelp() {
  console.log(`translations-agent — repository-aware localization automation

Usage:
  translations-agent [options]

Options:
  --target-locale <code>      Translate into this one locale only (e.g. fr); every other locale
                              file is left untouched. Fills in every key the locale file is
                              missing (or has empty), plus keys changed in the source locale —
                              use it to add a new language. Progress is saved as it goes.
  --dry-run                   Run the full pipeline (model calls, validation, scoring) but
                              skip the final disk writes. Report stats remain accurate.
                              Saves no progress: an interrupted dry run starts over.
  --yes, -y                   Skip the interactive permission prompt (for CI / scripting).
  --json                      Emit the final report as JSON on stdout. Progress and tool
                              call narration are routed to stderr.
  --no-web-validate           Disable web search validation for ambiguous/legal content
  --source-locale <code>      Override source-locale auto-detection
  --root <path>               Operate on a directory other than cwd
  --model <name>              Override the model (default: gpt-4o-mini for OpenAI, claude-opus-4-7 for Anthropic)
  --no-html-report            Skip writing the HTML run report (enabled by default)
  --no-resume                 Skip loading a saved checkpoint and start from the beginning.
                              Progress is still saved for future resume unless --dry-run is set.
  --glossary                  Build a glossary from existing locale files during pre-flight.
                              If every target locale for a key has an exact match, the AI call
                              is skipped and the glossary translation is used directly (score 100%).
  --help, -h                  Show this help message

Provider selection (set one in your .env or environment):
  OPENAI_API_KEY              Uses OpenAI agents SDK (gpt-4o-mini)
  ANTHROPIC_API_KEY           Uses Anthropic Claude agent SDK (claude-opus-4-7)
  CLAUDE_CODE_USE_BEDROCK=1   Uses Anthropic Claude agent SDK via Amazon Bedrock.
                              Requires AWS credentials + AWS_REGION. Pass a Bedrock
                              model id via --model or ANTHROPIC_MODEL.

If more than one is set, the agent will ask which provider to use at startup.

The agent must be run inside a git repository. It detects changed source-locale keys
and translates them into target locale files in the same directory.`);
}

// ── Provider detection ─────────────────────────────────────────────────────────

// Amazon Bedrock authenticates the Anthropic Claude Agent SDK via AWS
// credentials instead of an ANTHROPIC_API_KEY. When CLAUDE_CODE_USE_BEDROCK is
// set, the SDK routes model calls through Bedrock using the standard AWS
// credential chain (env vars, shared profile, SSO).
function isUsingBedrock(): boolean {
  const v = process.env.CLAUDE_CODE_USE_BEDROCK?.trim().toLowerCase();
  return v === "1" || v === "true";
}

async function detectProvider(): Promise<Provider> {
  const hasOpenAI = !!(process.env.OPENAI_API_KEY?.trim());
  const hasAnthropic = !!(process.env.ANTHROPIC_API_KEY?.trim());
  const usingBedrock = isUsingBedrock();

  if (hasOpenAI && (hasAnthropic || usingBedrock)) return askProviderChoice();
  if (hasOpenAI) return "openai";
  if (hasAnthropic || usingBedrock) return "anthropic";

  console.error(`
ERROR: No API key found.

Set one of the following in your .env file or environment:

  OPENAI_API_KEY=<key>       → uses OpenAI agents SDK  (default model: gpt-4o-mini)
  ANTHROPIC_API_KEY=<key>    → uses Anthropic Claude SDK (default model: claude-opus-4-7)
  CLAUDE_CODE_USE_BEDROCK=1  → uses Anthropic Claude SDK via Amazon Bedrock
                               (also set AWS credentials + AWS_REGION; pass a
                                Bedrock model id with --model or ANTHROPIC_MODEL)
`);
  process.exit(1);
}

async function askProviderChoice(): Promise<Provider> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  console.log("\nBoth OPENAI_API_KEY and ANTHROPIC_API_KEY are set.");
  console.log("  1) OpenAI    (default model: gpt-4o-mini)");
  console.log("  2) Anthropic (default model: claude-opus-4-7)");
  const answer = await new Promise<string>((resolve) =>
    rl.question("\nWhich provider should be used? Enter 1 or 2: ", resolve),
  );
  rl.close();
  const choice = answer.trim();
  if (choice === "1") return "openai";
  if (choice === "2") return "anthropic";
  console.error("Invalid choice. Please enter 1 or 2.");
  process.exit(1);
}

// ── Permission prompt ──────────────────────────────────────────────────────────

async function askPermission(): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  console.log(`\nThe agent requires:`);
  console.log(`  ✓ Read access to repository`);
  console.log(`  ✓ Write access to localization files`);
  const answer = await new Promise<string>((resolve) =>
    rl.question(`\nContinue? (y/N) `, resolve),
  );
  rl.close();
  return answer.trim().toLowerCase() === "y" || answer.trim().toLowerCase() === "yes";
}

// ── Anthropic per-group execution ──────────────────────────────────────────────
// (The OpenAI equivalent, runOpenAIGroup, lives in tools-openai.ts.)

async function runAnthropicGroup(opts: {
  model: string;
  systemPrompt: string;
  group: object;
  makeServer: () => import("@anthropic-ai/claude-agent-sdk").McpSdkServerConfigWithInstance;
  quiet: boolean;
}): Promise<GroupRunOutcome> {
  const { query } = await import("@anthropic-ai/claude-agent-sdk");

  const prompt = `Translate this group:\n\n${JSON.stringify(opts.group, null, 2)}`;

  // Aborting kills the CLI subprocess and closes its transport, so a stalled
  // or finished session can never linger and interfere with later groups.
  const abortController = new AbortController();

  const q = query({
    prompt,
    options: {
      model: opts.model,
      systemPrompt: opts.systemPrompt,
      // Fresh MCP server instance per session — see buildAnthropicServer.
      mcpServers: { localizer: opts.makeServer() },
      allowedTools: ["mcp__localizer__commit_bundle"],
      tools: [],
      maxTurns: 5,
      abortController,
      // The bundled CLI retries failed API calls itself (default 10 times, with
      // backoff, including 401s) and reports nothing to the SDK stream while it
      // does — an expired login looked like a 30s turn timeout. Keep its own
      // retries short so the real error surfaces; runGroupWithRetry does the
      // waiting and retrying. A value the user set explicitly wins.
      env: { ...process.env, CLAUDE_CODE_MAX_RETRIES: process.env.CLAUDE_CODE_MAX_RETRIES ?? "2" },
      ...(process.env.DEBUG_TRACE
        ? {
            extraArgs: { debug: null },
            stderr: (data: string) => process.stderr.write(`  [sdk] ${data}\n`),
          }
        : {}),
    },
  });

  const out = opts.quiet ? () => {} : (s: string) => process.stdout.write(s);
  const usage: TokenUsage = { inputTokens: 0, outputTokens: 0 };

  // Manual iterator with a per-turn timeout + heartbeat, so a wedged session
  // cannot stall the whole run. A pre-commit timeout is a FAILURE the caller
  // must handle (retry / report), never a silent skip.
  const TURN_TIMEOUT_MS = 30_000;
  // Once commit_bundle has run, the group's translation work is already done and
  // persisted. The SDK often stalls here waiting for a closing assistant message
  // that never comes, so don't burn the full turn timeout on it — wait only
  // briefly for any trailing result, then move on to the next group.
  const POST_COMMIT_TIMEOUT_MS = 8_000;
  const HEARTBEAT_MS = 5_000;
  const iter = q[Symbol.asyncIterator]();
  let commitBundleCalled = false;
  let failure: RunFailure | null = null;
  // The provider's own error (expired login, billing, overload) as reported by
  // the SDK. More specific than a timeout or a transport error, so it wins.
  let sdkFailure: RunFailure | null = null;

  try {
    while (true) {
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      let heartbeatId: ReturnType<typeof setInterval> | undefined;
      let iterResult: IteratorResult<unknown>;
      const turnStart = Date.now();
      const turnTimeout = commitBundleCalled ? POST_COMMIT_TIMEOUT_MS : TURN_TIMEOUT_MS;

      try {
        heartbeatId = setInterval(() => {
          const elapsed = Math.round((Date.now() - turnStart) / 1000);
          const ctx = commitBundleCalled ? " after commit_bundle" : "";
          process.stderr.write(`  [waiting for agent${ctx}… ${elapsed}s]\n`);
        }, HEARTBEAT_MS);

        iterResult = await Promise.race([
          iter.next(),
          new Promise<never>((_, reject) => {
            timeoutId = setTimeout(
              () => reject(new Error("agent turn timeout")),
              turnTimeout,
            );
          }),
        ]);
      } catch (e) {
        if ((e as Error).message === "agent turn timeout") {
          if (commitBundleCalled) {
            process.stderr.write(`  [agent turn wrapped up after ${turnTimeout / 1000}s — proceeding]\n`);
          } else {
            process.stderr.write(`  [agent turn timed out after ${turnTimeout / 1000}s]\n`);
            failure = { message: `turn timed out after ${turnTimeout / 1000}s without commit_bundle` };
          }
          break;
        }
        // SDK/transport error (e.g. process died). Surface it to the caller
        // instead of crashing the whole run; other groups can still proceed.
        failure = { message: (e as Error).message };
        break;
      } finally {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
        if (heartbeatId !== undefined) clearInterval(heartbeatId);
      }

      if (iterResult.done) break;

      const message = iterResult.value as { type: string; message?: unknown; subtype?: string; error?: string };
      sdkFailure ??= failureFromSdkMessage(message);
      if (message.type === "assistant" && message.error) {
        // SDK-synthesized error text; the retry loop prints it, classified.
      } else if (message.type === "assistant") {
        const blocks = (message.message as { content: Array<{ type: string; text?: string; name?: string }> }).content;
        for (const block of blocks) {
          if (block.type === "text" && block.text) out(block.text);
          else if (block.type === "tool_use" && block.name) {
            out(`  → [tool] ${block.name}\n`);
            if (block.name === "mcp__localizer__commit_bundle") commitBundleCalled = true;
          }
        }
      } else if (message.type === "result") {
        const r = message as any;
        const u = r.usage ?? {};
        const inputTokens =
          (u.input_tokens ?? 0) +
          (u.cache_creation_input_tokens ?? 0);
        const outputTokens = u.output_tokens ?? 0;
        usage.inputTokens += inputTokens;
        usage.outputTokens += outputTokens;
        break;
      }
    }
  } finally {
    // Tear the session down deterministically: abort kills the subprocess and
    // closes the transport (the SDK's iterator return() alone does neither —
    // readSdkMessages has no cleanup, so a leaked session's late teardown used
    // to detach the shared MCP server from the NEXT session's transport).
    abortController.abort();
    // Let the generator settle, but never hang on it: its pending next() may
    // only resolve once the killed subprocess's streams close.
    await Promise.race([
      Promise.resolve(iter.return?.()).catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, 2_000)),
    ]);
  }

  return { usage, failure: sdkFailure ?? failure };
}

// ── Token usage ledger ────────────────────────────────────────────────────────

type UsageLedger = {
  totalInputTokens: number;
  totalOutputTokens: number;
  runs: number;
  lastUpdated: string;
};

async function updateTokenLedger(root: string, run: TokenUsage): Promise<UsageLedger> {
  const ledgerPath = path.join(root, ".translations-agent-usage.json");
  let ledger: UsageLedger = { totalInputTokens: 0, totalOutputTokens: 0, runs: 0, lastUpdated: "" };
  try {
    ledger = JSON.parse(await fs.readFile(ledgerPath, "utf8")) as UsageLedger;
  } catch {
    // first run — start from zero
  }
  ledger.totalInputTokens += run.inputTokens;
  ledger.totalOutputTokens += run.outputTokens;
  ledger.runs += 1;
  ledger.lastUpdated = new Date().toISOString();
  await fs.writeFile(ledgerPath, JSON.stringify(ledger, null, 2) + "\n", "utf8");
  return ledger;
}

// ── Report ─────────────────────────────────────────────────────────────────────

type FailedGroup = { bundleId: string; keyPath: string; locales: string[]; reason: string };

function printReport(r: ReportStats, failedGroups: FailedGroup[] = []) {
  console.log(`\nLocalization Agent Complete\n`);
  console.log(`Detected:`);
  console.log(`- ${r.detectedBundles} bundle${r.detectedBundles === 1 ? "" : "s"}`);
  console.log(`- source locale: ${r.sourceLocale}`);
  console.log(`- target locales: ${r.targetLocales.join(", ")}`);
  console.log(`\nChanges:`);
  console.log(`- ${r.changedKeys} changed key${r.changedKeys === 1 ? "" : "s"}`);
  console.log(`- ${r.translatedAuto} translated automatically`);
  console.log(`- ${r.flaggedForReview} flagged for review`);
  console.log(`\nUpdated:`);
  for (const f of r.updatedFiles) console.log(`- ${f}`);
  if (r.reviewKeys.length > 0) {
    console.log(`\nReview Required:`);
    for (const k of r.reviewKeys)
      console.log(`- ${k.bundle}/${k.locale}: ${k.keyPath}${k.reason ? ` (${k.reason})` : ""}`);
  }
  if (failedGroups.length > 0) {
    console.log(`\nFAILED (not translated):`);
    for (const f of failedGroups)
      console.log(`- ${f.bundleId}: ${f.keyPath} × [${f.locales.join(", ")}] — ${f.reason}`);
    console.log(`\nExecution finished with ${failedGroups.length} FAILED key group(s).`);
    console.log(`Re-run the agent to retry the failed groups.`);
  } else {
    console.log(`\nExecution finished successfully.`);
    console.log(`Run the agent again after future repository changes.`);
  }
}

// ── Glossary bypass helper ─────────────────────────────────────────────────────

function resolveGroupFromGlossary(
  group: { bundleId: string; keyPath: string; locales: Array<{ taskId: string; targetLocale: string }> },
  sourceValue: string,
  glossary: GlossaryEntry[],
): Array<{ taskId: string; targetLocale: string; value: string }> | null {
  const resolved: Array<{ taskId: string; targetLocale: string; value: string }> = [];
  for (const locale of group.locales) {
    const match = findExactMatch(glossary, sourceValue, locale.targetLocale);
    if (match === null) return null;
    resolved.push({ taskId: locale.taskId, targetLocale: locale.targetLocale, value: match });
  }
  return resolved;
}

// ── Main ───────────────────────────────────────────────────────────────────────

async function main() {
  const cli = parseArgs(process.argv.slice(2));
  if (cli.help) {
    printHelp();
    process.exit(0);
  }

  // In --json mode, stdout is reserved for the final JSON report. Every other
  // human-readable line (banner, pre-flight progress, tool-call narration,
  // per-bundle commit logs) routes through `info`, which targets stderr in
  // JSON mode and stdout otherwise.
  const info = cli.json
    ? (msg: string) => process.stderr.write(msg + "\n")
    : (msg: string) => process.stdout.write(msg + "\n");

  const provider = await detectProvider();
  // On Bedrock the model must be a Bedrock model / inference-profile id, not a
  // bare Anthropic alias. Precedence: --model > ANTHROPIC_MODEL env > default.
  const DEFAULT_BEDROCK_MODEL = "us.anthropic.claude-sonnet-4-5-20250929-v1:0";
  const anthropicDefault = isUsingBedrock() ? DEFAULT_BEDROCK_MODEL : "claude-opus-4-7";
  const model =
    cli.model ??
    process.env.ANTHROPIC_MODEL ??
    (provider === "openai" ? "gpt-4o-mini" : anthropicDefault);

  info(`translations-agent  [provider: ${provider}, model: ${model}${cli.dryRun ? ", DRY-RUN" : ""}]`);
  info(`Root: ${cli.root}`);
  if (cli.dryRun) {
    info(
      "DRY RUN: nothing is written and no progress is saved — an interrupted dry run starts over from the beginning.\n" +
        "Run without --dry-run to translate and keep progress.",
    );
  }

  if (!(await isGitRepo(cli.root))) {
    console.error(`ERROR: ${cli.root} is not a git repository.`);
    process.exit(1);
  }

  if (!cli.yes) {
    const proceed = await askPermission();
    if (!proceed) {
      info("Aborted.");
      process.exit(1);
    }
  }

  info("\n→ Pre-flight: scanning repository, diffing source locale, building work queue…");

  try {
    await ensureCleanGitState(cli.root);
  } catch (e) {
    console.error(`ERROR: ${(e as Error).message}`);
    process.exit(1);
  }

  let scannedBundles;
  try {
    scannedBundles = await scanRepository(cli.root, cli.sourceLocale);
  } catch (e) {
    console.error(`ERROR: ${(e as Error).message}`);
    process.exit(1);
  }

  if (scannedBundles.length === 0) {
    info("No locale bundles detected. Exiting.");
    process.exit(0);
  }

  let bundles = scannedBundles;
  if (cli.targetLocale) {
    const selection = selectTargetLocale(scannedBundles, cli.targetLocale);
    if (!selection.ok) {
      console.error(`ERROR: ${selection.error}`);
      process.exit(1);
    }
    bundles = selection.bundles;
    info(`  Target locale: ${selection.locale} — only ${selection.locale}.json files are translated; other locale files are left untouched.`);
    for (const id of selection.skippedBundles) info(`  Skipping bundle ${id}: it has no ${selection.locale}.json.`);
  }

  info(`  Detected ${bundles.length} bundle(s):`);
  for (const b of bundles) {
    info(
      `    ${b.id}: source=${b.sourceLocale}, targets=[${b.targets.map((t) => t.locale).join(", ")}]`,
    );
  }

  const changedByBundle = new Map<string, Awaited<ReturnType<typeof detectChangedKeys>>>();
  for (const bundle of bundles) {
    const changes = await detectChangedKeys(cli.root, bundle.sourceFile.absPath);
    if (cli.targetLocale) {
      // A new language has no source diff; fill every key its file lacks.
      const target = bundle.targets[0]!;
      const missing = findMissingKeys(bundle, target);
      const merged = mergeChangedKeys(changes, missing);
      info(
        `  ${bundle.id}: ${missing.length} key(s) missing in ${target.locale}.json, ` +
          `${changes.length} changed in ${bundle.sourceLocale}.json → ${merged.length} to translate`,
      );
      changedByBundle.set(bundle.id, merged);
    } else {
      changedByBundle.set(bundle.id, changes);
    }
  }
  const totalChanges = [...changedByBundle.values()].reduce((s, list) => s + list.length, 0);
  info(`  Total ${cli.targetLocale ? "keys to translate" : "changed source-locale keys"}: ${totalChanges}`);

  if (totalChanges === 0) {
    info(
      cli.targetLocale
        ? `\n${cli.targetLocale} already has every source key, and nothing changed in the source locale. Nothing to translate.`
        : "\nNo translation changes detected.\nRun the agent again after future repository changes.",
    );
    process.exit(0);
  }

  const allTasks = buildWorkQueue({ bundles, changedByBundle });

  // ── Checkpoint / resume ──────────────────────────────────────────────────
  const headSha = await getHeadSha(cli.root);
  // Digests cover every scanned bundle, not just this run's: a checkpoint is
  // shared across --target-locale runs and must not look stale to any of them.
  const sourceDigests: Record<string, string> = {};
  for (const bundle of scannedBundles) {
    const contents = await fs.readFile(bundle.sourceFile.absPath, "utf8");
    sourceDigests[bundle.id] = digestContents(contents);
  }

  let checkpoint: Checkpoint | null = null;
  let tasks = allTasks;

  if (!cli.noResume && !cli.dryRun && headSha) {
    const saved = await loadCheckpoint(cli.root);
    if (saved && isCheckpointValid(saved, headSha, sourceDigests)) {
      // A checkpoint only survives a run that did not finish — say why.
      const savedAt = new Date(saved.timestamp).toLocaleString();
      info(
        saved.lastStop
          ? `  Previous run did not finish: ${saved.lastStop.reason} (${new Date(saved.lastStop.at).toLocaleString()}).`
          : `  Previous run ended unexpectedly (killed, crashed or the machine shut down); last progress saved ${savedAt}.`,
      );
      // This run's own stop reason replaces it; an unexplained death must not
      // inherit the previous run's reason.
      delete saved.lastStop;
      await saveCheckpoint(cli.root, saved);
      // Per (key, locale): progress saved by a run for another locale does
      // not skip this run's work.
      const resumedTasks = filterCompletedTasks(allTasks, saved.completed);
      const skipped = allTasks.length - resumedTasks.length;
      if (skipped > 0) {
        info(`  Resuming from checkpoint — ${skipped} task(s) already completed, ${resumedTasks.length} remaining.`);
        tasks = resumedTasks;
        checkpoint = saved;
      } else {
        info(`  None of the saved progress applies to this run — starting from the first key group.`);
        checkpoint = saved;
      }
    } else if (saved) {
      info(`  Checkpoint found but is stale (HEAD or source changed) — starting fresh.`);
      await deleteCheckpoint(cli.root);
    }
  }

  if (!checkpoint && !cli.dryRun && headSha) {
    checkpoint = {
      schema: 1,
      timestamp: new Date().toISOString(),
      headSha,
      sourceDigests,
      completed: [],
    };
    await saveCheckpoint(cli.root, checkpoint);
  }

  info(`  Work queue: ${tasks.length} task(s) (cartesian product of changes × target locales).`);

  let glossary: GlossaryEntry[] = [];
  if (cli.glossary) {
    info("  Building glossary from existing locale files…");
    const localeEntries: import("../lib/glossary.js").LocaleEntries[] = [];
    for (const bundle of bundles) {
      localeEntries.push({ locale: bundle.sourceLocale, entries: bundle.sourceFile.entries });
      for (const t of bundle.targets) {
        localeEntries.push({ locale: t.locale, entries: t.entries });
      }
    }
    const autoBuilt = buildGlossary(localeEntries, bundles[0]?.sourceLocale ?? "en");
    const seedPath = path.resolve(__dirname, "..", "data", "glossary-seed.json");
    let seed: GlossaryEntry[] = [];
    try {
      const raw = await fs.readFile(seedPath, "utf8");
      seed = JSON.parse(raw) as GlossaryEntry[];
    } catch { /* no seed file — that's fine */ }
    glossary = mergeWithSeed(autoBuilt, seed);
    info(`  Glossary: ${glossary.length} entries`);
  }

  const localeRulesPath = path.resolve(__dirname, "..", "data", "locale-rules.json");
  const localeRulesRaw = await fs.readFile(localeRulesPath, "utf8");
  const localeRules = JSON.parse(localeRulesRaw) as Record<string, unknown>;

  let finalReport: ReportStats | null = null;
  // Server-side commit signal per key group ("bundleId::keyPath"). This — not
  // anything the agent says — is the source of truth for group success.
  const committedGroups = new Set<string>();
  // Target locales each key group covers in this run ("bundleId::keyPath").
  const localesByGroup = new Map<string, string[]>();
  for (const t of tasks) {
    const key = `${t.bundleId}::${t.keyPath}`;
    const list = localesByGroup.get(key) ?? [];
    if (!list.includes(t.targetLocale)) list.push(t.targetLocale);
    localesByGroup.set(key, list);
  }
  // Groups that never committed after all attempts. A non-empty list means the
  // run must exit non-zero: a dropped key group is a failure, never a skip.
  const failedGroups: Array<{ bundleId: string; keyPath: string; locales: string[]; reason: string }> = [];
  const webSearchByTaskId = new Map<string, HtmlWebSearchEvent[]>();
  const fallbackWebSearchEvents: HtmlWebSearchEvent[] = [];
  const commonDeps = {
    tasks,
    bundles,
    localeRules,
    webValidationEnabled: cli.webValidate,
    dryRun: cli.dryRun,
    onReport: (s: ReportStats) => { finalReport = s; },
    webSearchByTaskId,
    fallbackWebSearchEvents,
    webSearcher: cli.webValidate
      ? async (queries: Array<{ taskId: string; targetLocale: string; query: string }>) => {
          if (provider === "anthropic") {
            await runAnthropicBatchWebSearch(queries, webSearchByTaskId);
          } else {
            await runBatchWebSearch(queries, webSearchByTaskId);
          }
        }
      : undefined,
    glossary: glossary.length > 0 ? glossary : undefined,
    resolvedFromGlossary: glossary.length > 0 ? new Set<string>() : undefined,
    // Route MCP handler logs through `info` so they respect --json mode.
    log: (msg: string) => info(`  ${msg}`),
    onGroupCommitted: async (bundleId: string, keyPath: string) => {
      committedGroups.add(`${bundleId}::${keyPath}`);
      if (checkpoint) {
        // Record which locales this group covered (only the target locale on
        // a --target-locale run), so other locales still get translated.
        const locales = localesByGroup.get(`${bundleId}::${keyPath}`);
        checkpoint.completed.push({ bundleId, keyPath, ...(locales ? { locales } : {}) });
        checkpoint.timestamp = new Date().toISOString();
        await saveCheckpoint(cli.root, checkpoint);
      }
    },
  };

  // ── Stop reporting ───────────────────────────────────────────────────────
  // Every way the run can stop early (outside signal, login/quota failure,
  // failed groups) says how far it got and records why in the checkpoint, so
  // the next run can report it before resuming.
  const totalGroups = new Set(allTasks.map((t) => `${t.bundleId}::${t.keyPath}`)).size;
  describeProgress = () => {
    if (!checkpoint) return cli.dryRun ? "Dry run: nothing was saved." : `${committedGroups.size} key group(s) translated.`;
    return `Progress saved: ${checkpoint.completed.length} of ${totalGroups} key group(s) translated.`;
  };
  recordStop = async (reason: string) => {
    if (!checkpoint) return;
    checkpoint.lastStop = { reason, at: new Date().toISOString() };
    try {
      await saveCheckpoint(cli.root, checkpoint);
    } catch {
      /* best effort — the completed list is already on disk */
    }
  };

  // Build group preview: collapse the cartesian work queue back into the
  // {bundleId, keyPath} groups the agent actually iterates over. Keep
  // insertion order so the preview reflects dequeue order.
  const groupMap = new Map<string, { bundleId: string; keyPath: string; placement: string; targetLocales: string[] }>();
  for (const t of tasks) {
    const key = `${t.bundleId}::${t.keyPath}`;
    let entry = groupMap.get(key);
    if (!entry) {
      entry = { bundleId: t.bundleId, keyPath: t.keyPath, placement: t.placement, targetLocales: [] };
      groupMap.set(key, entry);
    }
    entry.targetLocales.push(t.targetLocale);
  }
  const groupCount = groupMap.size;
  info(`  Key groups: ${groupCount} (each agent call handles one group, fresh context per group).`);

  info(`\n→ Launching agent (${provider})…\n`);

  const groupSystemPrompt = await buildGroupSystemPrompt({ webValidationEnabled: cli.webValidate });
  const tokenUsage: TokenUsage = { inputTokens: 0, outputTokens: 0 };

  // Provider-specific: how one agent attempt at one group runs. Everything
  // else (glossary bypass, retry, failure tracking) is shared below, so every
  // provider handles failures identically (invariant 10).
  let handlers: ReturnType<typeof buildOpenAITools>["handlers"];
  let runAttempt: (group: object) => Promise<GroupRunOutcome>;
  if (provider === "openai") {
    const built = buildOpenAITools(commonDeps);
    handlers = built.handlers;
    runAttempt = (group) =>
      runOpenAIGroup({ model, systemPrompt: groupSystemPrompt, group, commitTool: built.commitTool, quiet: cli.json });
  } else {
    const built = buildAnthropicServer(commonDeps);
    handlers = built.handlers;
    runAttempt = (group) =>
      runAnthropicGroup({ model, systemPrompt: groupSystemPrompt, group, makeServer: built.makeServer, quiet: cli.json });
  }

  let groupNum = 0;
  // Set when a failure that retrying cannot fix ends the run early.
  let stoppedBy: ClassifiedFailure | null = null;
  while (true) {
    const { group } = JSON.parse(await handlers.nextKeyGroup()) as { group: (KeyGroupResponse & { newValue: string }) | null };
    if (!group) break;
    groupNum++;

    if (glossary.length > 0) {
      const preResolved = resolveGroupFromGlossary(group, group.newValue, glossary);
      if (preResolved) {
        info(`  [group ${groupNum}/${groupCount}] glossary bypass (${preResolved.length} locale(s))`);
        for (const r of preResolved) commonDeps.resolvedFromGlossary!.add(r.taskId);
        await handlers.commitBundle({
          bundleId: group.bundleId,
          updates: preResolved.map((r) => ({
            targetLocale: r.targetLocale,
            keyPath: group.keyPath,
            value: r.value,
            needsReview: false,
          })),
        });
        continue;
      }
    }

    info(`  [group ${groupNum}/${groupCount}] translating…`);
    const result = await runGroupWithRetry({
      groupKey: `${group.bundleId}::${group.keyPath}`,
      committedGroups,
      runAttempt: () => runAttempt(group),
      onAttemptFailed: (attempt, maxAttempts, failure, retryInMs) => {
        info(`  [group ${groupNum}/${groupCount}] attempt ${attempt}/${maxAttempts} failed — ${formatFailure(failure)}`);
        if (retryInMs !== null) {
          const when = retryInMs > 0 ? `in ${Math.round(retryInMs / 1000)}s` : "now";
          info(`  [group ${groupNum}/${groupCount}] retrying ${when} (attempt ${attempt + 1}/${maxAttempts})…`);
        }
      },
    });
    tokenUsage.inputTokens += result.usage.inputTokens;
    tokenUsage.outputTokens += result.usage.outputTokens;
    if (!result.committed) {
      const failure = result.failure ?? classifyFailure({ message: "agent finished without calling commit_bundle" });
      failedGroups.push({
        bundleId: group.bundleId,
        keyPath: group.keyPath,
        locales: group.locales.map((l) => l.targetLocale),
        reason: formatFailure(failure),
      });
      // Every remaining group would fail the same way (expired login, empty
      // quota, bad model id) — stop now instead of burning through the queue.
      if (failure.fatal) {
        stoppedBy = failure;
        break;
      }
    }
  }
  if (stoppedBy) {
    // The provider is unusable right now; deferred web searches would fail too.
    info(`\n→ Skipping deferred web searches (run stopped early).`);
  } else {
    info(`\n→ Running deferred web searches…`);
    await handlers.flushWebSearches();
  }
  info(`→ Building report…`);
  await handlers.emitReport();

  if (finalReport) {
    const report: ReportStats = finalReport;
    // Delete the checkpoint only when every group committed. On partial
    // failure the checkpoint stays, so a re-run retries just the failed
    // groups instead of starting over.
    if (!cli.dryRun && failedGroups.length === 0 && !stoppedBy) {
      await deleteCheckpoint(cli.root);
    }

    if (cli.json) {
      // The single piece of content that goes to stdout in JSON mode.
      const jsonOut = {
        ...report,
        ...(failedGroups.length > 0 ? { failedGroups } : {}),
        ...(stoppedBy
          ? { stoppedEarly: { category: stoppedBy.category, message: stoppedBy.message, hint: stoppedBy.hint } }
          : {}),
      };
      process.stdout.write(JSON.stringify(jsonOut, null, 2) + "\n");
    } else {
      printReport(report, failedGroups);
      const ledger = await updateTokenLedger(cli.root, tokenUsage);
      info(`\nToken usage (this run):  ${tokenUsage.inputTokens.toLocaleString()} in / ${tokenUsage.outputTokens.toLocaleString()} out`);
      info(`Token usage (all runs):  ${ledger.totalInputTokens.toLocaleString()} in / ${ledger.totalOutputTokens.toLocaleString()} out  (${ledger.runs} run${ledger.runs === 1 ? "" : "s"})`);
      if (cli.dryRun) {
        info("\n[dry-run] No files were written. Re-run without --dry-run to apply.");
      }
    }

    if (cli.htmlReport) {
      try {
        const htmlReportPath = await writeHtmlReport(cli.root, report);
        info(`HTML report: ${htmlReportPath}`);
      } catch (e) {
        console.error(`Failed to write HTML report: ${(e as Error).message}`);
      }
    }

    if (stoppedBy) {
      await recordStop(formatFailure(stoppedBy));
      console.error(`\nSTOPPED EARLY — ${formatFailure(stoppedBy)}`);
      if (stoppedBy.hint) console.error(`  ${stoppedBy.hint}`);
      console.error(`  ${describeProgress()} ${groupCount - groupNum} key group(s) were not attempted.`);
      console.error(`  Re-run the same command to continue where it stopped.`);
      process.exit(EXIT_STOPPED_EXTERNAL);
    }
    if (failedGroups.length > 0) {
      await recordStop(`${failedGroups.length} key group(s) failed`);
      console.error(`\nERROR: ${failedGroups.length} key group(s) failed and were NOT translated (see FAILED section above).`);
      console.error(`Progress is checkpointed — re-run the agent to retry only the failed groups.`);
      process.exit(3);
    }
    process.exit(0);
  }

  console.error("\nAgent finished without emitting a report. Some translations may not have been written.");
  process.exit(2);
}

// ── Exit paths ─────────────────────────────────────────────────────────────────

/** Stopped early by a problem outside the script (login, quota, model id). */
const EXIT_STOPPED_EXTERNAL = 4;

// Assigned once the run's checkpoint exists; until then there is no progress.
let describeProgress: () => string = () => "No translations had started yet.";
let recordStop: (reason: string) => Promise<void> = async () => {};

const SIGNAL_CAUSES: Record<"SIGINT" | "SIGTERM" | "SIGHUP", { cause: string; exitCode: number }> = {
  SIGINT: { cause: "Ctrl-C was pressed", exitCode: 130 },
  SIGTERM: { cause: "the process was terminated, e.g. a CI/container timeout or `kill`", exitCode: 143 },
  SIGHUP: { cause: "the terminal or SSH session was closed", exitCode: 129 },
};

// Registering these also stops @openai/agents' own SIGTERM handler from
// exiting with code 0 (it only exits itself when it is the sole listener).
let stopping = false;
for (const [signal, { cause, exitCode }] of Object.entries(SIGNAL_CAUSES)) {
  process.on(signal, async () => {
    if (stopping) process.exit(exitCode); // second signal: leave immediately
    stopping = true;
    console.error(`\nSTOPPED FROM OUTSIDE THE SCRIPT — received ${signal}: ${cause}.`);
    console.error(`  ${describeProgress()}`);
    console.error(`  Re-run the same command to continue where it stopped.`);
    await recordStop(`stopped from outside by ${signal} (${cause})`);
    process.exit(exitCode);
  });
}

main().catch(async (err) => {
  const failure = classifyFailure({ message: (err as Error)?.message ?? String(err) });
  console.error(`\nFATAL — ${formatFailure(failure)}`);
  if (failure.hint) console.error(`  ${failure.hint}`);
  console.error(`  ${describeProgress()}`);
  if (failure.source !== "external") console.error((err as Error)?.stack ?? String(err));
  await recordStop(`crashed: ${formatFailure(failure)}`);
  process.exit(1);
});
