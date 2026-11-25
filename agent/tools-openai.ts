import { z } from "zod";
import { Agent, run, tool, type Model, type Tool } from "@openai/agents";
import { makeHandlers, type ServerDeps, type ReportStats, type ToolHandlers } from "./tools-core.js";
import type { GroupRunOutcome, TokenUsage } from "./group-runner.js";
import type { RunFailure } from "../lib/failure-classifier.js";

export type { ServerDeps, ReportStats };

// ── Per-group execution ────────────────────────────────────────────────────────

// Mirrors the Anthropic runner's pre-commit turn timeout. The run stops at the
// commit itself (stopAtToolNames), so no separate post-commit wait is needed.
const TURN_TIMEOUT_MS = 30_000;

/**
 * One agent run for one key group. Never throws: model/network errors, max-turn
 * exhaustion and stalls come back as `failure` so the caller can retry the
 * group (runGroupWithRetry) instead of the whole run crashing. Success itself
 * is decided by the server-side commit signal, not by this return value.
 */
export async function runOpenAIGroup(opts: {
  model: string | Model;
  systemPrompt: string;
  group: object;
  commitTool: Tool;
  quiet: boolean;
  turnTimeoutMs?: number;
}): Promise<GroupRunOutcome> {
  const turnTimeoutMs = opts.turnTimeoutMs ?? TURN_TIMEOUT_MS;
  const agent = makeGroupAgent({
    model: opts.model,
    systemPrompt: opts.systemPrompt,
    commitTool: opts.commitTool,
  });

  const prompt = `Translate this group:\n\n${JSON.stringify(opts.group, null, 2)}`;
  const out = opts.quiet ? () => {} : (s: string) => process.stdout.write(s);
  const usage: TokenUsage = { inputTokens: 0, outputTokens: 0 };

  // Aborting cancels the in-flight model request, so a stalled run can never
  // keep going (and commit late) underneath the next group.
  const abortController = new AbortController();
  let streamedResult: Awaited<ReturnType<typeof run>> | undefined;
  let reader: ReadableStreamDefaultReader<unknown> | undefined;
  let timedOut = false;
  let commitCalled = false;
  let failure: RunFailure | null = null;

  try {
    streamedResult = await run(agent, prompt, {
      stream: true,
      maxTurns: 5,
      signal: abortController.signal,
    });
    reader = (streamedResult.toStream() as ReadableStream<unknown>).getReader();

    while (true) {
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      let next: { done: boolean; value?: unknown };
      try {
        next = await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => {
            timeoutId = setTimeout(() => reject(new Error("agent turn timeout")), turnTimeoutMs);
          }),
        ]);
      } finally {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
      }
      if (next.done) break;

      const event = next.value as { type: string; item?: { type: string; rawItem: unknown } };
      if (event.type !== "run_item_stream_event" || !event.item) continue;
      const item = event.item;
      if (item.type === "tool_call_item") {
        const call = item.rawItem as { name?: string };
        if (call.name) out(`  → [tool] ${call.name}\n`);
        if (call.name === "commit_bundle") commitCalled = true;
      } else if (item.type === "message_output_item") {
        const content = (item.rawItem as { content?: Array<{ type: string; text?: string }> }).content ?? [];
        for (const block of content) {
          if (block.type === "output_text" && block.text) out(block.text);
        }
      }
    }

    if (!commitCalled) failure = { message: "agent finished without calling commit_bundle" };
  } catch (e) {
    const message = (e as Error).message ?? String(e);
    if (message === "agent turn timeout") {
      timedOut = true;
      process.stderr.write(`  [agent turn timed out after ${turnTimeoutMs / 1000}s]\n`);
      failure = { message: `turn timed out after ${turnTimeoutMs / 1000}s without commit_bundle` };
    } else {
      // openai APIError carries the HTTP status and provider error code; they
      // distinguish e.g. an exhausted quota from a rate limit (both 429).
      const { status, code } = e as { status?: unknown; code?: unknown };
      failure = {
        message,
        ...(typeof status === "number" ? { status } : {}),
        ...(typeof code === "string" ? { code } : {}),
      };
    }
  } finally {
    // Release the stream lock first (this also rejects a still-pending read).
    // @openai/agents 0.0.11 cancels the result stream from an async abort
    // listener, and that cancel throws — from an event listener, crashing the
    // process — if the stream is still locked or has already errored. A run
    // that finished or errored has no request in flight, so only a timeout
    // needs the abort.
    try {
      reader?.releaseLock();
    } catch {
      /* already released */
    }
    if (timedOut && !streamedResult?.error) abortController.abort();
  }

  // Tokens spent on a failed attempt still count toward the run's usage.
  for (const r of (streamedResult as any)?.rawResponses ?? []) {
    usage.inputTokens += r.usage?.inputTokens ?? 0;
    usage.outputTokens += r.usage?.outputTokens ?? 0;
  }
  return { usage, failure };
}

// ── Per-group agent ────────────────────────────────────────────────────────────

// `model` also accepts a Model instance so tests can script the run loop.
export function makeGroupAgent(opts: {
  model: string | Model;
  systemPrompt: string;
  commitTool: Tool;
}): Agent {
  return new Agent({
    name: "Translations Agent",
    instructions: opts.systemPrompt,
    model: opts.model,
    tools: [opts.commitTool],
    // The system prompt forbids any text after the commit, but the run loop
    // only terminates on a non-empty final text message — an obedient model
    // would spin silent turns into Max turns exceeded. End the run at the
    // commit itself instead.
    toolUseBehavior: { stopAtToolNames: ["commit_bundle"] },
  });
}

// ── Parameter schemas ──────────────────────────────────────────────────────────

const commitBundleParams = z.object({
  bundleId: z.string(),
  updates: z.array(
    z.object({
      targetLocale: z.string(),
      keyPath: z.string(),
      value: z.string(),
      needsReview: z.boolean(),
      failureReason: z.string().nullable().optional(),
    }),
  ),
});

// ── Tool builder ───────────────────────────────────────────────────────────────

export function buildOpenAITools(deps: ServerDeps) {
  const h: ToolHandlers = makeHandlers(deps);

  const commitTool = tool({
    name: "commit_bundle",
    description:
      "Persist translation updates for a single bundle. Call ONCE per key group with one entry in `updates` for every locale you translated. Every update keyPath must be `group.keyPath` verbatim (never rewrite its locale prefix); mismatched keyPaths are rejected. The server validates placeholder structure and locale rules, scores confidence, and overrides needsReview to true when confidence is low (escalate or mandatory tier). Set needsReview=true if you have specific quality concerns; the server may also set it independently. Use this — never use raw Write on locale JSON.",
    parameters: commitBundleParams,
    execute: async (input: z.infer<typeof commitBundleParams>) => h.commitBundle(input),
  });

  const allTools = [
    tool({
      name: "next_key_group",
      description:
        "Dequeue the next key group from the work queue. Returns {group, remaining} where group is null when the queue is drained. The group includes all pre-computed context: normalized source text, placeholder list, domain classification, and per-locale data (rules, placement constraints, translation memory). Process all locales in the group in a single reasoning turn, then call commit_bundle once.",
      parameters: z.object({}),
      execute: async () => h.nextKeyGroup(),
    }),

    commitTool,

    tool({
      name: "emit_report",
      description:
        "Emit the final localization report. Call this exactly once after next_key_group returns a null group.",
      parameters: z.object({}),
      execute: async () => h.emitReport(),
    }),
  ];

  const toolNames = allTools.map((t) => t.name);
  return { tools: allTools, toolNames, handlers: h, commitTool };
}
