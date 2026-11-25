import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { failureFromSdkMessage } from "../../agent/tools-anthropic.js";

// Message shapes captured from @anthropic-ai/claude-agent-sdk 0.1.77 (bundled
// Claude CLI) against a local fake API returning the provider's real error
// responses, with CLAUDE_CODE_MAX_RETRIES=1.

const usage = {
  input_tokens: 0,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
  output_tokens: 0,
  server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
  service_tier: "standard",
  cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
};

function syntheticErrorMessage(text: string, error: string) {
  return {
    type: "assistant",
    message: {
      id: "msg_synthetic",
      type: "message",
      role: "assistant",
      model: "<synthetic>",
      content: [{ type: "text", text }],
      stop_reason: "stop_sequence",
      stop_sequence: "",
      usage,
      context_management: null,
    },
    parent_tool_use_id: null,
    error,
    uuid: "00000000-0000-0000-0000-000000000001",
    session_id: "00000000-0000-0000-0000-000000000002",
  };
}

function resultMessage(fields: Record<string, unknown>) {
  return {
    type: "result",
    duration_ms: 653,
    duration_api_ms: 0,
    num_turns: 1,
    total_cost_usd: 0,
    usage,
    modelUsage: {},
    permission_denials: [],
    uuid: "00000000-0000-0000-0000-000000000003",
    session_id: "00000000-0000-0000-0000-000000000002",
    ...fields,
  };
}

describe("failureFromSdkMessage — real reason from Anthropic / Bedrock sessions", () => {
  it("reads an expired Bedrock (AWS) session from the SDK's error message", () => {
    const failure = failureFromSdkMessage(
      syntheticErrorMessage(
        "API Error: 403 The security token included in the request is expired · Please run /login",
        "authentication_failed",
      ),
    );
    assert.deepEqual(failure, {
      message: "API Error: 403 The security token included in the request is expired · Please run /login",
      sdkErrorType: "authentication_failed",
    });
  });

  it("reads a billing error", () => {
    const failure = failureFromSdkMessage(syntheticErrorMessage("Credit balance is too low", "billing_error"));
    assert.deepEqual(failure, { message: "Credit balance is too low", sdkErrorType: "billing_error" });
  });

  it("reads an error result that had no typed message before it", () => {
    const failure = failureFromSdkMessage(
      resultMessage({ subtype: "success", is_error: true, result: "Invalid API key · Please run /login" }),
    );
    assert.deepEqual(failure, { message: "Invalid API key · Please run /login" });
  });

  it("reports an error result subtype with the SDK's error list", () => {
    const failure = failureFromSdkMessage(
      resultMessage({ subtype: "error_during_execution", is_error: true, errors: ["API Error: 529 Overloaded"] }),
    );
    assert.deepEqual(failure, { message: "API Error: 529 Overloaded" });
  });

  it("falls back to the result subtype when the error list is empty", () => {
    const failure = failureFromSdkMessage(resultMessage({ subtype: "error_max_turns", is_error: true, errors: [] }));
    assert.deepEqual(failure, { message: "agent ended with error_max_turns" });
  });

  it("never treats the model's own text as a failure reason", () => {
    const modelText = {
      ...syntheticErrorMessage("I cannot translate this: the credentials label is ambiguous.", "unused"),
      error: undefined,
    };
    assert.equal(failureFromSdkMessage(modelText), null);
  });

  it("ignores a successful result", () => {
    assert.equal(failureFromSdkMessage(resultMessage({ subtype: "success", is_error: false, result: "" })), null);
  });
});
