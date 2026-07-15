import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { flatten, type JsonObject } from "../../lib/flatten-json.js";
import { makeHandlers, type ReportStats, type KeyGroupResponse } from "../../agent/tools-core.js";
import { buildWorkQueue } from "../../agent/work-queue.js";
import type { Bundle, LocaleFile } from "../../agent/repository.js";
import type { ChangedKey } from "../../agent/git.js";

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

/**
 * Fixture mirroring the logikcull bundle shape: every locale file wraps its
 * content in a root key matching the locale name ({"en": {...}}), so the
 * changed keyPath carries an "en." prefix.
 */
async function makeWrapperFixture(tmpDir: string) {
  const enJson: JsonObject = { en: { billing: { legal_hold: "Legal Hold" } } };
  const deJson: JsonObject = { de: { billing: {} } };
  const frJson: JsonObject = { fr: { billing: {} } };
  await writeJson(path.join(tmpDir, "en.json"), enJson);
  await writeJson(path.join(tmpDir, "de.json"), deJson);
  await writeJson(path.join(tmpDir, "fr.json"), frJson);

  const bundle: Bundle = {
    id: "locales",
    dir: tmpDir,
    sourceLocale: "en",
    sourceFile: localeFile(tmpDir, "en", enJson),
    targets: [localeFile(tmpDir, "de", deJson), localeFile(tmpDir, "fr", frJson)],
    localeWrapper: true,
  };

  const changed: ChangedKey[] = [
    { keyPath: "en.billing.legal_hold", oldValue: null, newValue: "Legal Hold", status: "added" },
  ];
  const tasks = buildWorkQueue({ bundles: [bundle], changedByBundle: new Map([[bundle.id, changed]]) });
  return { bundle, tasks };
}

describe("commitBundle — keyPath canonicalization against the current group", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "keypath-canon-test-"));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("syncs report, checkpoint, and stats when the agent swaps the locale-wrapper prefix", async () => {
    const { bundle, tasks } = await makeWrapperFixture(tmpDir);

    const committed: string[] = [];
    let report: ReportStats | null = null;
    const handlers = makeHandlers({
      tasks,
      bundles: [bundle],
      localeRules: {},
      webValidationEnabled: false,
      dryRun: false,
      onReport: (s) => { report = s; },
      onGroupCommitted: (_bundleId, keyPath) => { committed.push(keyPath); },
      log: () => {},
    });

    const { group } = JSON.parse(await handlers.nextKeyGroup()) as { group: KeyGroupResponse };
    assert.equal(group.keyPath, "en.billing.legal_hold");

    // The observed failure mode: the agent rewrites the wrapper prefix per
    // target locale instead of sending group.keyPath verbatim.
    await handlers.commitBundle({
      bundleId: bundle.id,
      updates: [
        { targetLocale: "de", keyPath: "de.billing.legal_hold", value: "Legal Hold", needsReview: false },
        { targetLocale: "fr", keyPath: "fr.billing.legal_hold", value: "Conservation légale", needsReview: false },
      ],
    });
    await handlers.emitReport();

    // Checkpoint/committedGroups signal must use the group's canonical keyPath.
    assert.deepEqual(committed, ["en.billing.legal_hold"]);

    // The report must contain the group with every locale's data.
    assert.ok(report, "emitReport must produce stats");
    const stats: ReportStats = report!;
    const groups = stats.htmlReport?.groups ?? [];
    assert.equal(groups.length, 1);
    assert.equal(groups[0]!.keyPath, "en.billing.legal_hold");
    const locales = groups[0]!.locales.map((l) => l.locale).sort();
    assert.deepEqual(locales, ["de", "fr"]);
    const fr = groups[0]!.locales.find((l) => l.locale === "fr")!;
    assert.equal(fr.translation, "Conservation légale");

    // Each locale counted once — no double counting, no silent misses.
    assert.equal(stats.translatedAuto, 2);

    // Writes still land in the right spot in each target file.
    const de = await readJson(path.join(tmpDir, "de.json"));
    const frFile = await readJson(path.join(tmpDir, "fr.json"));
    assert.equal(((de.de as JsonObject).billing as JsonObject).legal_hold, "Legal Hold");
    assert.equal(((frFile.fr as JsonObject).billing as JsonObject).legal_hold, "Conservation légale");
  });

  it("canonicalizes a keyPath with the target locale prepended (no wrapper swap)", async () => {
    const { bundle, tasks } = await makeWrapperFixture(tmpDir);

    const committed: string[] = [];
    let report: ReportStats | null = null;
    const handlers = makeHandlers({
      tasks,
      bundles: [bundle],
      localeRules: {},
      webValidationEnabled: false,
      dryRun: false,
      onReport: (s) => { report = s; },
      onGroupCommitted: (_bundleId, keyPath) => { committed.push(keyPath); },
      log: () => {},
    });

    await handlers.nextKeyGroup();
    await handlers.commitBundle({
      bundleId: bundle.id,
      updates: [
        // Agent prepends the target locale to the full group keyPath.
        { targetLocale: "de", keyPath: "de.en.billing.legal_hold", value: "Legal Hold", needsReview: false },
        { targetLocale: "fr", keyPath: "en.billing.legal_hold", value: "Conservation légale", needsReview: false },
      ],
    });
    await handlers.emitReport();

    assert.deepEqual(committed, ["en.billing.legal_hold"]);
    const stats: ReportStats = report!;
    const groups = stats.htmlReport?.groups ?? [];
    assert.equal(groups.length, 1);
    assert.deepEqual(groups[0]!.locales.map((l) => l.locale).sort(), ["de", "fr"]);
    assert.equal(stats.translatedAuto, 2);
  });

  it("rejects updates whose keyPath cannot be resolved to the current group", async () => {
    const { bundle, tasks } = await makeWrapperFixture(tmpDir);

    const committed: string[] = [];
    let report: ReportStats | null = null;
    const handlers = makeHandlers({
      tasks,
      bundles: [bundle],
      localeRules: {},
      webValidationEnabled: false,
      dryRun: false,
      onReport: (s) => { report = s; },
      onGroupCommitted: (_bundleId, keyPath) => { committed.push(keyPath); },
      log: () => {},
    });

    await handlers.nextKeyGroup();
    const result = JSON.parse(await handlers.commitBundle({
      bundleId: bundle.id,
      updates: [
        { targetLocale: "de", keyPath: "totally.other.key", value: "Legal Hold", needsReview: false },
      ],
    })) as { rejected: Array<{ keyPath: string; reason: string }> };
    await handlers.emitReport();

    // The bad update is surfaced to the agent, never written or checkpointed.
    assert.equal(result.rejected.length, 1);
    assert.equal(result.rejected[0]!.keyPath, "totally.other.key");
    assert.deepEqual(committed, []);
    const stats: ReportStats = report!;
    assert.equal(stats.translatedAuto, 0);
    const de = await readJson(path.join(tmpDir, "de.json"));
    assert.equal((de.de as JsonObject as { totally?: unknown }).totally, undefined);
    assert.equal((de as { totally?: unknown }).totally, undefined);
  });
});
