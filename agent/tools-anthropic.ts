import { z } from "zod";
import { tool, createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import { makeHandlers, type ServerDeps, type ReportStats, type ToolHandlers } from "./tools-core.js";
import type { RunFailure } from "../lib/failure-classifier.js";

export type { ServerDeps, ReportStats };

// ── Session failure extraction ─────────────────────────────────────────────────

/**
 * Extracts why a Claude Agent SDK session failed from one streamed message, or
 * null if the message reports no failure. The SDK does not throw on provider
 * errors (expired login, billing, overload): the bundled CLI emits a synthetic
 * assistant message carrying a typed `error`, then a result with
 * `is_error: true`. Only those SDK-flagged messages count — the model's own
 * text never becomes a failure reason.
 */
export function failureFromSdkMessage(message: unknown): RunFailure | null {
  const m = message as {
    type?: string;
    error?: string;
    message?: { content?: Array<{ type: string; text?: string }> };
    subtype?: string;
    is_error?: boolean;
    result?: string;
    errors?: string[];
  };

  if (m.type === "assistant" && m.error) {
    const text = (m.message?.content ?? [])
      .filter((b) => b.type === "text" && b.text)
      .map((b) => b.text)
      .join(" ")
      .trim();
    return { message: text || m.error, sdkErrorType: m.error };
  }

  if (m.type === "result") {
    if (m.subtype && m.subtype !== "success") {
      const errors = (m.errors ?? []).filter(Boolean);
      return { message: errors.length > 0 ? errors.join("; ") : `agent ended with ${m.subtype}` };
    }
    if (m.is_error) return { message: m.result || "agent ended with an error" };
  }

  return null;
}

// ── Helpers ────────────────────────────────────────────────────────────────────

type AnthropicResult = {
  content: Array<{ type: "text"; text: string }>;
  isError?: true;
};

function wrapResult(jsonStr: string): AnthropicResult {
  let isError = false;
  try {
    const parsed = JSON.parse(jsonStr);
    isError = typeof parsed === "object" && parsed !== null && "error" in parsed;
  } catch {
    // not JSON — treat as success text
  }
  return {
    content: [{ type: "text", text: jsonStr }],
    ...(isError ? { isError: true as const } : {}),
  };
}

// ── Tool builder ───────────────────────────────────────────────────────────────

export function buildAnthropicServer(deps: ServerDeps) {
  const h: ToolHandlers = makeHandlers(deps);

  const allTools = [
    tool(
      "commit_bundle",
      "Persist translation updates for a single bundle. Call ONCE per key group with one entry in `updates` for every locale you translated. Every update keyPath must be `group.keyPath` verbatim (never rewrite its locale prefix); mismatched keyPaths are rejected. The server validates placeholder structure and locale rules, scores confidence, and overrides needsReview to true when confidence is low (escalate or mandatory tier). Set needsReview=true if you have specific quality concerns; the server may also set it independently. Use this — never use raw Write on locale JSON.",
      {
        bundleId: z.string(),
        updates: z.array(
          z.object({
            targetLocale: z.string(),
            keyPath: z.string(),
            value: z.string(),
            needsReview: z.boolean(),
            failureReason: z.string().optional(),
          }),
        ),
      },
      async ({
        bundleId,
        updates,
      }: {
        bundleId: string;
        updates: Array<{
          targetLocale: string;
          keyPath: string;
          value: string;
          needsReview: boolean;
          failureReason?: string;
        }>;
      }) => wrapResult(await h.commitBundle({ bundleId, updates })),
    ),

  ];

  const toolNames = allTools.map((t) => `mcp__localizer__${t.name}`);

  // An MCP server instance can only be attached to one transport at a time, so
  // every query() session needs its own instance. Sharing one instance lets a
  // previous session's teardown detach the server from the current session's
  // transport, silently dropping MCP responses (initialize and tool results).
  const makeServer = () =>
    createSdkMcpServer({
      name: "localizer",
      version: "0.1.0",
      tools: allTools,
    });

  return { server: makeServer(), makeServer, toolNames, handlers: h };
}
