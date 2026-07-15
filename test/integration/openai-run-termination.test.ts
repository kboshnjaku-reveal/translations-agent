import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { run, setTracingDisabled, type Model, type ModelRequest, type protocol } from "@openai/agents";
import { flatten, type JsonObject } from "../../lib/flatten-json.js";
import { buildOpenAITools, makeGroupAgent } from "../../agent/tools-openai.js";
import { buildWorkQueue } from "../../agent/work-queue.js";
import type { Bundle, LocaleFile } from "../../agent/repository.js";
import type { ChangedKey } from "../../agent/git.js";
import type { KeyGroupResponse } from "../../agent/tools-core.js";

setTracingDisabled(true);

async function writeJson(filePath: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(data, null, 2) + "\n", "utf8");
}

async function readJson(filePath: string): Promise<JsonObject> {
  return JSON.parse(await fs.readFile(filePath, "utf8")) as JsonObject;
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

async function makeFixture(tmpDir: string) {
  const enJson: JsonObject = { billing: { legal_hold: "Legal Hold" } };
  await writeJson(path.join(tmpDir, "en.json"), enJson);
  await writeJson(path.join(tmpDir, "de.json"), {});
  await writeJson(path.join(tmpDir, "fr.json"), {});

  const bundle: Bundle = {
    id: "locales",
    dir: tmpDir,
    sourceLocale: "en",
    sourceFile: localeFile(tmpDir, "en", enJson),
    targets: [localeFile(tmpDir, "de", {}), localeFile(tmpDir, "fr", {})],
    localeWrapper: false,
  };

  const changed: ChangedKey[] = [
    { keyPath: "billing.legal_hold", oldValue: null, newValue: "Legal Hold", status: "added" },
  ];
  const tasks = buildWorkQueue({ bundles: [bundle], changedByBundle: new Map([[bundle.id, changed]]) });
  return { bundle, tasks };
}

/**
 * Replays the failure observed with gpt-4o-mini under the "no text of any
 * kind" instruction: one commit_bundle call, then empty assistant messages
 * on every subsequent turn — never a final text message.
 */
class ScriptedModel implements Model {
  calls = 0;

  constructor(private readonly commitArguments: string) {}

  async getResponse(): Promise<never> {
    throw new Error("non-streaming path not used by runOpenAIGroup");
  }

  async *getStreamedResponse(_request: ModelRequest): AsyncIterable<protocol.StreamEvent> {
    this.calls += 1;
    const output: protocol.OutputModelItem[] =
      this.calls === 1
        ? [
            {
              type: "function_call",
              id: "fc_1",
              callId: "call_1",
              name: "commit_bundle",
              status: "completed",
              arguments: this.commitArguments,
            },
          ]
        : [
            {
              type: "message",
              id: `msg_${this.calls}`,
              role: "assistant",
              status: "completed",
              content: [{ type: "output_text", text: "" }],
            },
          ];
    yield {
      type: "response_done",
      response: {
        id: `resp_${this.calls}`,
        usage: { requests: 1, inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        output,
      },
    };
  }
}

describe("OpenAI run loop — termination after commit_bundle", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "openai-termination-test-"));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("ends the run at the commit without re-invoking a model that emits no text", async () => {
    const { bundle, tasks } = await makeFixture(tmpDir);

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
    const model = new ScriptedModel(
      JSON.stringify({
        bundleId: bundle.id,
        updates: [
          { targetLocale: "de", keyPath: group.keyPath, value: "Legal Hold", needsReview: false },
          { targetLocale: "fr", keyPath: group.keyPath, value: "Conservation légale", needsReview: false },
        ],
      }),
    );

    const agent = makeGroupAgent({ model, systemPrompt: "test", commitTool });
    const streamedResult = await run(agent, `Translate this group:\n\n${JSON.stringify(group)}`, {
      stream: true,
      maxTurns: 5,
    });
    for await (const _event of streamedResult) {
      // drain, mirroring runOpenAIGroup
    }
    await streamedResult.completed;

    // The commit landed exactly once and the run stopped there — no extra
    // model turns burning toward the maxTurns ceiling.
    assert.deepEqual(committed, ["billing.legal_hold"]);
    assert.equal(model.calls, 1);

    const de = await readJson(path.join(tmpDir, "de.json"));
    assert.deepEqual(de, { billing: { legal_hold: "Legal Hold" } });
  });
});
