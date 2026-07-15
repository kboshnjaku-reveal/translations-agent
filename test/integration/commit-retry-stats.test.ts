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

describe("commitBundle — stats stay correct when a group commits more than once (retry)", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "commit-retry-stats-test-"));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("counts each locale once when the same group commits twice", async () => {
    const { bundle, tasks } = await makeFixture(tmpDir);

    let report: ReportStats | null = null;
    const handlers = makeHandlers({
      tasks,
      bundles: [bundle],
      localeRules: {},
      webValidationEnabled: false,
      dryRun: false,
      onReport: (s) => { report = s; },
      log: () => {},
    });

    const { group } = JSON.parse(await handlers.nextKeyGroup()) as { group: KeyGroupResponse };
    const updates = [
      { targetLocale: "de", keyPath: group.keyPath, value: "Legal Hold", needsReview: false },
      { targetLocale: "fr", keyPath: group.keyPath, value: "Conservation légale", needsReview: false },
    ];

    // The outer loop retries a group when the first commit is not attributed
    // to it in time — the agent then commits the same group a second time.
    await handlers.commitBundle({ bundleId: bundle.id, updates });
    await handlers.commitBundle({ bundleId: bundle.id, updates });
    await handlers.emitReport();

    assert.ok(report, "emitReport must produce stats");
    const stats: ReportStats = report!;
    assert.equal(stats.translatedAuto, 2);
    assert.equal(stats.flaggedForReview, 0);
    assert.deepEqual(stats.reviewKeys, []);
  });

  it("keeps the last commit's value and review flag per locale", async () => {
    const { bundle, tasks } = await makeFixture(tmpDir);

    let report: ReportStats | null = null;
    const handlers = makeHandlers({
      tasks,
      bundles: [bundle],
      localeRules: {},
      webValidationEnabled: false,
      dryRun: false,
      onReport: (s) => { report = s; },
      log: () => {},
    });

    const { group } = JSON.parse(await handlers.nextKeyGroup()) as { group: KeyGroupResponse };
    await handlers.commitBundle({
      bundleId: bundle.id,
      updates: [
        { targetLocale: "de", keyPath: group.keyPath, value: "Legal Hold", needsReview: false },
        { targetLocale: "fr", keyPath: group.keyPath, value: "Conservation legale", needsReview: true, failureReason: "unsure about accent" },
      ],
    });
    await handlers.commitBundle({
      bundleId: bundle.id,
      updates: [
        { targetLocale: "de", keyPath: group.keyPath, value: "Gesetzliche Aufbewahrung", needsReview: true, failureReason: "term needs review" },
        { targetLocale: "fr", keyPath: group.keyPath, value: "Conservation légale", needsReview: false },
      ],
    });
    await handlers.emitReport();

    const stats: ReportStats = report!;
    assert.equal(stats.translatedAuto, 1);
    assert.equal(stats.flaggedForReview, 1);
    assert.equal(stats.reviewKeys.length, 1);
    assert.equal(stats.reviewKeys[0]!.locale, "de");
    assert.equal(stats.reviewKeys[0]!.reason, "term needs review");

    const groups = stats.htmlReport?.groups ?? [];
    assert.equal(groups.length, 1);
    const de = groups[0]!.locales.find((l) => l.locale === "de")!;
    const fr = groups[0]!.locales.find((l) => l.locale === "fr")!;
    assert.equal(de.translation, "Gesetzliche Aufbewahrung");
    assert.equal(de.needsReview, true);
    assert.equal(fr.translation, "Conservation légale");
    assert.equal(fr.needsReview, false);
  });

  it("queues one web search per locale, reflecting the last commit's value", async () => {
    const { bundle, tasks } = await makeFixture(tmpDir);

    let received: Array<{ taskId: string; targetLocale: string; query: string }> | null = null;
    const handlers = makeHandlers({
      tasks,
      bundles: [bundle],
      localeRules: {},
      webValidationEnabled: true,
      dryRun: false,
      onReport: () => {},
      webSearcher: async (queries) => { received = [...queries]; },
      log: () => {},
    });

    const { group } = JSON.parse(await handlers.nextKeyGroup()) as { group: KeyGroupResponse };
    await handlers.commitBundle({
      bundleId: bundle.id,
      updates: [
        { targetLocale: "de", keyPath: group.keyPath, value: "Legal Hold", needsReview: false },
        { targetLocale: "fr", keyPath: group.keyPath, value: "Conservation legale", needsReview: false },
      ],
    });
    await handlers.commitBundle({
      bundleId: bundle.id,
      updates: [
        { targetLocale: "de", keyPath: group.keyPath, value: "Gesetzliche Aufbewahrung", needsReview: false },
        { targetLocale: "fr", keyPath: group.keyPath, value: "Conservation légale", needsReview: false },
      ],
    });
    await handlers.flushWebSearches();

    assert.ok(received, "webSearcher must be called");
    const queries: Array<{ taskId: string; targetLocale: string; query: string }> = received!;
    assert.equal(queries.length, 2);
    const deQueries = queries.filter((q) => q.targetLocale === "de");
    assert.equal(deQueries.length, 1);
    assert.ok(deQueries[0]!.query.includes("Gesetzliche Aufbewahrung"));
  });
});
