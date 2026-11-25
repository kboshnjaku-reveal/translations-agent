import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import type http from "node:http";
import { baseEnv, git, runCli, startFakeApi, type FakeApi } from "../helpers/cli-harness.js";

// End-to-end --target-locale runs: the real CLI against a throwaway git repo,
// with OpenAI pointed at a local fake Responses API that "translates" each key
// as "[<locale>] <source text>" by calling commit_bundle. No external traffic.

const EXIT_STOPPED_EXTERNAL = 4;

const EN = {
  common: { save: "Save", cancel: "Cancel", delete: "Delete" },
  nav: { home: "Home", settings: "Settings" },
};
const DE = {
  common: { save: "Speichern", cancel: "Abbrechen", delete: "Löschen" },
  nav: { home: "Startseite", settings: "Einstellungen" },
};

/**
 * A new language: en.json and de.json are complete and committed, fr.json was
 * just added with no keys. en.json has no diff, so a normal run finds nothing.
 */
async function makeRepo(dir: string): Promise<void> {
  await fs.mkdir(path.join(dir, "locales"), { recursive: true });
  await writeJson(path.join(dir, "locales/en.json"), EN);
  await writeJson(path.join(dir, "locales/de.json"), DE);
  await writeJson(path.join(dir, "locales/fr.json"), {});
  git(dir, "init", "-q");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "init");
}

async function writeJson(file: string, data: unknown): Promise<void> {
  await fs.writeFile(file, JSON.stringify(data, null, 2) + "\n", "utf8");
}

async function readJson(file: string): Promise<unknown> {
  return JSON.parse(await fs.readFile(file, "utf8"));
}

type Group = { bundleId: string; keyPath: string; newValue: string; locales: Array<{ targetLocale: string }> };

/** Extracts the key group the CLI sent to the model (see runOpenAIGroup's prompt). */
function groupFromRequest(body: string): Group {
  const request = JSON.parse(body) as { input: Array<{ role?: string; content?: unknown }> };
  for (const item of request.input) {
    if (item.role !== "user") continue;
    const text =
      typeof item.content === "string"
        ? item.content
        : (item.content as Array<{ text?: string }>).map((c) => c.text ?? "").join("");
    const marker = "Translate this group:";
    if (text.includes(marker)) return JSON.parse(text.slice(text.indexOf(marker) + marker.length)) as Group;
  }
  throw new Error(`no key group in request: ${body.slice(0, 300)}`);
}

/**
 * Fake OpenAI Responses API (streaming). Answers every group with a
 * commit_bundle call. `failFrom` makes request N and later fail with a 401,
 * to stop a run part-way through.
 */
function translatingApi(seen: Group[], opts: { failFrom?: number } = {}) {
  let n = 0;
  return (_req: http.IncomingMessage, body: string, res: http.ServerResponse) => {
    n += 1;
    if (opts.failFrom !== undefined && n >= opts.failFrom) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Incorrect API key provided.", type: "invalid_request_error", param: null, code: "invalid_api_key" } }));
      return;
    }
    const group = groupFromRequest(body);
    seen.push(group);
    const args = JSON.stringify({
      bundleId: group.bundleId,
      updates: group.locales.map((l) => ({
        targetLocale: l.targetLocale,
        keyPath: group.keyPath,
        value: `[${l.targetLocale}] ${group.newValue}`,
        needsReview: false,
      })),
    });
    const response = {
      id: `resp_${n}`,
      object: "response",
      created_at: 0,
      status: "completed",
      model: "gpt-4o-mini",
      output: [{ type: "function_call", id: `fc_${n}`, call_id: `call_${n}`, name: "commit_bundle", arguments: args, status: "completed" }],
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", sequence_number: 0, response: { ...response, status: "in_progress", output: [] } })}\n\n`);
    res.end(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", sequence_number: 1, response })}\n\n`);
  };
}

describe("CLI --target-locale — translate one locale file, all of its missing keys", () => {
  let repo: string;
  let api: FakeApi | undefined;
  const env = (url: string) => ({ ...baseEnv(), OPENAI_API_KEY: "sk-fake", OPENAI_BASE_URL: `${url}/v1` });

  beforeEach(async () => {
    repo = await fs.mkdtemp(path.join(os.tmpdir(), "cli-target-locale-"));
    await makeRepo(repo);
  });

  afterEach(async () => {
    await api?.close();
    api = undefined;
    await fs.rm(repo, { recursive: true, force: true });
  });

  it("fills every key the new locale file is missing and leaves other locale files untouched", async () => {
    const seen: Group[] = [];
    api = await startFakeApi(translatingApi(seen));
    const deBefore = await fs.readFile(path.join(repo, "locales/de.json"), "utf8");

    const run = await runCli(repo, env(api.url), { args: ["--target-locale", "fr"] });

    assert.equal(run.code, 0, run.output);
    assert.deepEqual(await readJson(path.join(repo, "locales/fr.json")), {
      common: { save: "[fr] Save", cancel: "[fr] Cancel", delete: "[fr] Delete" },
      nav: { home: "[fr] Home", settings: "[fr] Settings" },
    });
    assert.equal(await fs.readFile(path.join(repo, "locales/de.json"), "utf8"), deBefore);
    // The model was only ever asked for French.
    assert.deepEqual([...new Set(seen.flatMap((g) => g.locales.map((l) => l.targetLocale)))], ["fr"]);
    assert.equal(seen.length, 5);
  });

  it("resumes an interrupted run without redoing the keys it already translated", async () => {
    const firstSeen: Group[] = [];
    api = await startFakeApi(translatingApi(firstSeen, { failFrom: 3 }));
    const first = await runCli(repo, env(api.url), { args: ["--target-locale", "fr"] });
    assert.equal(first.code, EXIT_STOPPED_EXTERNAL, first.output);
    assert.equal(firstSeen.length, 2);

    await api.close();
    const secondSeen: Group[] = [];
    api = await startFakeApi(translatingApi(secondSeen));
    const second = await runCli(repo, env(api.url), { args: ["--target-locale", "fr"] });

    assert.equal(second.code, 0, second.output);
    assert.match(second.output, /previous run did not finish/i);
    assert.deepEqual(
      secondSeen.map((g) => g.keyPath).sort(),
      ["common.delete", "nav.home", "nav.settings"],
    );
    assert.deepEqual(await readJson(path.join(repo, "locales/fr.json")), {
      common: { save: "[fr] Save", cancel: "[fr] Cancel", delete: "[fr] Delete" },
      nav: { home: "[fr] Home", settings: "[fr] Settings" },
    });
  });

  it("does not let progress saved for one locale skip the same key for another locale", async () => {
    // An English change: both fr and de need "common.save" re-translated.
    await writeJson(path.join(repo, "locales/en.json"), { ...EN, common: { ...EN.common, save: "Save changes" } });

    // French run: translates common.save first, then stops (progress kept).
    api = await startFakeApi(translatingApi([], { failFrom: 2 }));
    const fr = await runCli(repo, env(api.url), { args: ["--target-locale", "fr"] });
    assert.equal(fr.code, EXIT_STOPPED_EXTERNAL, fr.output);
    await api.close();

    // German run: common.save must still be translated for de.
    const deSeen: Group[] = [];
    api = await startFakeApi(translatingApi(deSeen));
    const de = await runCli(repo, env(api.url), { args: ["--target-locale", "de"] });

    assert.equal(de.code, 0, de.output);
    assert.deepEqual(deSeen.map((g) => g.keyPath), ["common.save"]);
    assert.deepEqual(await readJson(path.join(repo, "locales/de.json")), {
      ...DE,
      common: { ...DE.common, save: "[de] Save changes" },
    });
  });

  it("rejects a locale that has no file, saying which ones exist", async () => {
    const run = await runCli(repo, { ...baseEnv(), OPENAI_API_KEY: "sk-fake" }, { args: ["--target-locale", "es"] });

    assert.equal(run.code, 1, run.output);
    assert.match(run.output, /No "es" locale file found/);
    assert.match(run.output, /de, fr/);
  });

  it("warns up front that a dry run saves nothing and cannot be resumed", async () => {
    api = await startFakeApi(translatingApi([]));

    const run = await runCli(repo, env(api.url), { args: ["--target-locale", "fr", "--dry-run"] });

    assert.equal(run.code, 0, run.output);
    assert.match(run.output, /dry run.*nothing is written.*no progress is saved/is);
    assert.deepEqual(await readJson(path.join(repo, "locales/fr.json")), {});
  });
});
