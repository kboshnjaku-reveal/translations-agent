import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { setTracingDisabled, type Model, type ModelRequest, type protocol } from "@openai/agents";
import { classifyFailure } from "../../lib/failure-classifier.js";
import { flatten, type JsonObject } from "../../lib/flatten-json.js";
import { buildOpenAITools, runOpenAIGroup } from "../../agent/tools-openai.js";
import { buildWorkQueue } from "../../agent/work-queue.js";
import type { Bundle, LocaleFile } from "../../agent/repository.js";
import type { ChangedKey } from "../../agent/git.js";
import type { KeyGroupResponse } from "../../agent/tools-core.js";

setTracingDisabled(true);

async function writeJson(filePath: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(data, null, 2) + "\n", "utf8");
}

function localeFile(dir: string, locale: string, json: JsonObject): LocaleFile {
  return {
    locale,
    absPath: path.join(dir, `${locale}.json`),
    relPath: `locales/${locale}.json`,
    json,
    entries: flatten(json),
  };
}

async function setup(tmpDir: string) {
  const enJson: JsonObject = { billing: { legal_hold: "Legal Hold" } };
  await writeJson(path.join(tmpDir, "en.json"), enJson);
  await writeJson(path.join(tmpDir, "de.json"), {});

  const bundle: Bundle = {
    id: "locales",
    dir: tmpDir,
    sourceLocale: "en",
    sourceFile: localeFile(tmpDir, "en", enJson),
    targets: [localeFile(tmpDir, "de", {})],
    localeWrapper: false,
  };
  const changed: ChangedKey[] = [
    { keyPath: "billing.legal_hold", oldValue: null, newValue: "Legal Hold", status: "added" },
  ];
  const tasks = buildWorkQueue({ bundles: [bundle], changedByBundle: new Map([[bundle.id, changed]]) });

  const committed: string[] = [];
  const { handlers, commitTool } = buildOpenAITools({
    tasks,
    bundles: [bundle],
    localeRules: {},
    webValidationEnabled: false,
    dryRun: false,
    onReport: () => {},
    onGroupCommitted: (_bundleId, keyPath) => {
      committed.push(keyPath);
    },
    log: () => {},
  });
  const { group } = JSON.parse(await handlers.nextKeyGroup()) as { group: KeyGroupResponse };
  return { bundle, group, commitTool, committed };
}

function responseDone(output: protocol.OutputModelItem[]): protocol.StreamEvent {
  return {
    type: "response_done",
    response: {
      id: "resp_1",
      usage: { requests: 1, inputTokens: 11, outputTokens: 7, totalTokens: 18 },
      output,
    },
  };
}

/**
 * Same fields the openai@5 `APIError` (the version nested under
 * @openai/agents-openai, which is what actually throws inside run()) sets in
 * its constructor. The top-level openai@4 package is a different version and
 * cannot be imported under the tsx test loader.
 */
function apiError(status: number, body: { message: string; type: string; code: string | null; param?: string | null }) {
  return Object.assign(new Error(`${status} ${body.message}`), {
    status,
    headers: undefined,
    requestID: undefined,
    error: body,
    code: body.code,
    param: body.param ?? null,
    type: body.type,
  });
}

/** Fails the model request outright with the given error. */
class ErroringModel implements Model {
  constructor(private readonly error: Error) {}
  async getResponse(): Promise<never> {
    throw new Error("non-streaming path not used");
  }
  // eslint-disable-next-line require-yield
  async *getStreamedResponse(): AsyncIterable<protocol.StreamEvent> {
    throw this.error;
  }
}

/** Never responds; only an abort of the request's signal releases it. */
class StallingModel implements Model {
  signal: AbortSignal | undefined;
  async getResponse(): Promise<never> {
    throw new Error("non-streaming path not used");
  }
  // eslint-disable-next-line require-yield
  async *getStreamedResponse(request: ModelRequest): AsyncIterable<protocol.StreamEvent> {
    this.signal = request.signal;
    await new Promise<never>((_, reject) => {
      request.signal?.addEventListener("abort", () => reject(new Error("request aborted")));
    });
  }
}

/** Answers with prose and never calls commit_bundle. */
class TextOnlyModel implements Model {
  async getResponse(): Promise<never> {
    throw new Error("non-streaming path not used");
  }
  async *getStreamedResponse(): AsyncIterable<protocol.StreamEvent> {
    yield responseDone([
      {
        type: "message",
        id: "msg_1",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "I am unable to translate this group." }],
      },
    ]);
  }
}

/** Commits the group on its first and only turn. */
class CommittingModel implements Model {
  constructor(private readonly commitArguments: string) {}
  async getResponse(): Promise<never> {
    throw new Error("non-streaming path not used");
  }
  async *getStreamedResponse(): AsyncIterable<protocol.StreamEvent> {
    yield responseDone([
      {
        type: "function_call",
        id: "fc_1",
        callId: "call_1",
        name: "commit_bundle",
        status: "completed",
        arguments: this.commitArguments,
      },
    ]);
  }
}

describe("runOpenAIGroup — failures are reported, never thrown", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "openai-group-failure-test-"));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("returns the error as a failure when the model request fails", async () => {
    const { group, commitTool } = await setup(tmpDir);

    const outcome = await runOpenAIGroup({
      model: new ErroringModel(new Error("Connection error.")),
      systemPrompt: "test",
      group,
      commitTool,
      quiet: true,
    });

    assert.equal(outcome.failure?.message, "Connection error.");
  });

  it("passes the HTTP status and error code through, so an exhausted quota is not mistaken for a rate limit", async () => {
    const { group, commitTool } = await setup(tmpDir);
    // The message alone would not reveal it: same 429 status as a rate limit.
    const quotaError = apiError(429, {
      message: "Request rejected for this organization.",
      type: "insufficient_quota",
      code: "insufficient_quota",
    });

    const outcome = await runOpenAIGroup({ model: new ErroringModel(quotaError), systemPrompt: "test", group, commitTool, quiet: true });

    assert.ok(outcome.failure);
    assert.equal(classifyFailure(outcome.failure).category, "billing");
  });

  it("aborts a stalled model request after the turn timeout and reports it", async () => {
    const { group, commitTool } = await setup(tmpDir);
    const model = new StallingModel();

    const started = Date.now();
    const outcome = await runOpenAIGroup({
      model,
      systemPrompt: "test",
      group,
      commitTool,
      quiet: true,
      turnTimeoutMs: 50,
    });

    assert.match(outcome.failure?.message ?? "", /timed out/);
    assert.ok(Date.now() - started < 5_000, "runner must not wait on the stalled request");
    // The in-flight request is cancelled, not leaked into the next group.
    assert.equal(model.signal?.aborted, true);
  });

  it("reports a failure when the run ends without calling commit_bundle", async () => {
    const { group, commitTool, committed } = await setup(tmpDir);

    const outcome = await runOpenAIGroup({
      model: new TextOnlyModel(),
      systemPrompt: "test",
      group,
      commitTool,
      quiet: true,
    });

    assert.deepEqual(committed, []);
    assert.match(outcome.failure?.message ?? "", /without calling commit_bundle/);
  });

  it("reports no failure and counts tokens when the group commits", async () => {
    const { bundle, group, commitTool, committed } = await setup(tmpDir);
    const model = new CommittingModel(
      JSON.stringify({
        bundleId: bundle.id,
        updates: [{ targetLocale: "de", keyPath: group.keyPath, value: "Rechtliche Aufbewahrung", needsReview: false }],
      }),
    );

    const outcome = await runOpenAIGroup({ model, systemPrompt: "test", group, commitTool, quiet: true });

    assert.equal(outcome.failure, null);
    assert.deepEqual(committed, ["billing.legal_hold"]);
    assert.deepEqual(outcome.usage, { inputTokens: 11, outputTokens: 7 });
  });
});
