import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { flatten, type JsonObject } from "../../lib/flatten-json.js";
import { makeHandlers, type KeyGroupResponse } from "../../agent/tools-core.js";
import { buildWorkQueue } from "../../agent/work-queue.js";
import type { Bundle, LocaleFile } from "../../agent/repository.js";
import type { ChangedKey } from "../../agent/git.js";

function localeFile(locale: string, json: JsonObject): LocaleFile {
  return {
    locale,
    absPath: path.join("/nonexistent", `${locale}.json`),
    relPath: `locales/${locale}.json`,
    json,
    entries: flatten(json),
  };
}

async function firstGroup(targetLocales: string[], localeRules: Record<string, unknown>) {
  const enJson: JsonObject = { holds: { add_custodian: "Add custodian to legal hold" } };
  const bundle: Bundle = {
    id: "locales",
    dir: "/nonexistent",
    sourceLocale: "en",
    sourceFile: localeFile("en", enJson),
    targets: targetLocales.map((l) => localeFile(l, {})),
    localeWrapper: false,
  };
  const changed: ChangedKey[] = [
    { keyPath: "holds.add_custodian", oldValue: null, newValue: "Add custodian to legal hold", status: "added" },
  ];
  const tasks = buildWorkQueue({ bundles: [bundle], changedByBundle: new Map([[bundle.id, changed]]) });
  const handlers = makeHandlers({
    tasks,
    bundles: [bundle],
    localeRules,
    webValidationEnabled: false,
    dryRun: true,
    onReport: () => {},
    log: () => {},
  });
  const { group } = JSON.parse(await handlers.nextKeyGroup()) as { group: KeyGroupResponse };
  return group;
}

describe("nextKeyGroup — locale rules sent to the model", () => {
  it("passes every domainNotes entry of each target locale", async () => {
    const nlNotes = [
      "eDiscovery / legal domain: translate conservatively.",
      "Custodian → 'Custodian-NL'.",
      "Legal Hold → 'Legal-Hold-NL'.",
    ];
    const deNotes = ["Custodian → 'Depotverwalter'."];
    const group = await firstGroup(["nl", "de"], {
      nl: { formality: "Use u-form.", antiPatterns: [], domainNotes: nlNotes },
      de: { formality: "Use Sie-form.", antiPatterns: [], domainNotes: deNotes },
    });

    const byLocale = new Map(group.locales.map((l) => [l.targetLocale, l]));
    assert.deepEqual(byLocale.get("nl")?.domainNotes, nlNotes);
    assert.deepEqual(byLocale.get("de")?.domainNotes, deNotes);
  });

  it("sends an empty list for a locale whose rules have no domainNotes", async () => {
    const group = await firstGroup(["ja"], {});
    assert.deepEqual(group.locales[0]?.domainNotes, []);
  });
});
