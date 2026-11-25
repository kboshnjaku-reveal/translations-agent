import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { classifyFailure, formatFailure, type RunFailure } from "../../lib/failure-classifier.js";

// Real error shapes as each provider surfaces them.
const cases: Array<{ name: string; input: RunFailure; category: string; fatal: boolean; source: string }> = [
  // ── Login / credentials ──────────────────────────────────────────────────
  {
    name: "OpenAI invalid API key (401)",
    input: { message: "401 Incorrect API key provided: sk-abc. You can find your API key at https://platform.openai.com/account/api-keys.", status: 401 },
    category: "auth", fatal: true, source: "external",
  },
  {
    name: "Bedrock expired AWS session, flagged by the Claude SDK",
    input: { message: "API Error: 403 The security token included in the request is expired", sdkErrorType: "authentication_failed" },
    category: "auth", fatal: true, source: "external",
  },
  {
    name: "Bedrock expired AWS session, message only",
    input: { message: "ExpiredTokenException: The security token included in the request is expired" },
    category: "auth", fatal: true, source: "external",
  },
  {
    name: "Anthropic invalid key from the CLI",
    input: { message: "Invalid API key · Please run /login" },
    category: "auth", fatal: true, source: "external",
  },
  // ── Billing / quota ──────────────────────────────────────────────────────
  {
    name: "OpenAI quota exhausted (429 insufficient_quota) is billing, not a rate limit",
    input: { message: "429 You exceeded your current quota, please check your plan and billing details.", status: 429, code: "insufficient_quota" },
    category: "billing", fatal: true, source: "external",
  },
  {
    name: "Anthropic low credit balance",
    input: { message: "Your credit balance is too low to access the Anthropic API.", sdkErrorType: "billing_error" },
    category: "billing", fatal: true, source: "external",
  },
  // ── Configuration ────────────────────────────────────────────────────────
  {
    name: "OpenAI unknown model (404)",
    input: { message: "404 The model `gpt-4o-mni` does not exist or you do not have access to it.", status: 404 },
    category: "config", fatal: true, source: "external",
  },
  {
    name: "Bedrock invalid model id",
    input: { message: "API Error: 400 The provided model identifier is invalid.", sdkErrorType: "invalid_request" },
    category: "config", fatal: true, source: "external",
  },
  // ── Temporary external problems ──────────────────────────────────────────
  {
    name: "OpenAI rate limit (429 rate_limit_exceeded)",
    input: { message: "429 Rate limit reached for gpt-4o-mini in organization org-x on tokens per min.", status: 429, code: "rate_limit_exceeded" },
    category: "rate_limit", fatal: false, source: "external",
  },
  {
    name: "Bedrock throttling",
    input: { message: "ThrottlingException: Too many requests, please wait before trying again." },
    category: "rate_limit", fatal: false, source: "external",
  },
  {
    name: "OpenAI connection error",
    input: { message: "Connection error." },
    category: "network", fatal: false, source: "external",
  },
  {
    name: "DNS failure",
    input: { message: "getaddrinfo ENOTFOUND bedrock-runtime.us-east-1.amazonaws.com" },
    category: "network", fatal: false, source: "external",
  },
  {
    name: "Anthropic overloaded (529)",
    input: { message: "API Error: 529 Overloaded", sdkErrorType: "server_error" },
    category: "provider", fatal: false, source: "external",
  },
  {
    name: "OpenAI internal server error (500)",
    input: { message: "500 The server had an error while processing your request.", status: 500 },
    category: "provider", fatal: false, source: "external",
  },
  // ── Ambiguous / ours ─────────────────────────────────────────────────────
  {
    name: "turn timeout",
    input: { message: "turn timed out after 30s without commit_bundle" },
    category: "timeout", fatal: false, source: "unknown",
  },
  {
    name: "agent never committed",
    input: { message: "agent finished without calling commit_bundle" },
    category: "agent", fatal: false, source: "agent",
  },
  {
    name: "agent exhausted its turns",
    input: { message: "Max turns (5) exceeded" },
    category: "agent", fatal: false, source: "agent",
  },
];

describe("classifyFailure", () => {
  for (const c of cases) {
    it(c.name, () => {
      const result = classifyFailure(c.input);
      assert.equal(result.category, c.category);
      assert.equal(result.fatal, c.fatal);
      assert.equal(result.source, c.source);
      assert.equal(result.message, c.input.message);
    });
  }
});

describe("formatFailure", () => {
  it("names the category, says it came from outside the script, and keeps the provider's message", () => {
    const text = formatFailure(
      classifyFailure({ message: "The security token included in the request is expired", sdkErrorType: "authentication_failed" }),
    );
    assert.equal(text, "LOGIN / CREDENTIALS (outside the script): The security token included in the request is expired");
  });

  it("does not blame the outside world for agent-side failures", () => {
    const text = formatFailure(classifyFailure({ message: "agent finished without calling commit_bundle" }));
    assert.equal(text, "AGENT: agent finished without calling commit_bundle");
  });
});
