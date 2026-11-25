import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { flatten, type JsonObject } from "../../lib/flatten-json.js";
import { selectTargetLocale, findMissingKeys, mergeChangedKeys } from "../../agent/target-locale.js";
import type { Bundle, LocaleFile } from "../../agent/repository.js";
import type { ChangedKey } from "../../agent/git.js";

function localeFile(dir: string, locale: string, json: JsonObject): LocaleFile {
  return { locale, absPath: `/repo/${dir}/${locale}.json`, relPath: `${dir}/${locale}.json`, json, entries: flatten(json) };
}

function bundle(dir: string, source: JsonObject, targets: Record<string, JsonObject>, localeWrapper = false): Bundle {
  return {
    id: dir,
    dir: `/repo/${dir}`,
    sourceLocale: "en",
    sourceFile: localeFile(dir, "en", source),
    targets: Object.entries(targets).map(([locale, json]) => localeFile(dir, locale, json)),
    localeWrapper,
  };
}

describe("selectTargetLocale — only the requested locale file is worked on", () => {
  const app = bundle("locales", { a: "A" }, { de: { a: "A-de" }, fr: {} });
  const admin = bundle("admin/locales", { a: "A" }, { de: { a: "A-de" } });

  it("keeps only the requested locale and skips bundles that do not have it", () => {
    const sel = selectTargetLocale([app, admin], "fr");
    assert.ok(sel.ok);
    assert.deepEqual(
      sel.bundles.map((b) => ({ id: b.id, targets: b.targets.map((t) => t.locale) })),
      [{ id: "locales", targets: ["fr"] }],
    );
    assert.deepEqual(sel.skippedBundles, ["admin/locales"]);
  });

  it("does not modify the scanned bundles", () => {
    selectTargetLocale([app, admin], "fr");
    assert.deepEqual(app.targets.map((t) => t.locale), ["de", "fr"]);
  });

  it("matches the locale code case-insensitively and uses the file's spelling", () => {
    const sel = selectTargetLocale([app, admin], "FR");
    assert.ok(sel.ok);
    assert.equal(sel.locale, "fr");
  });

  it("rejects a locale no bundle has, listing the ones available", () => {
    const sel = selectTargetLocale([app, admin], "es");
    assert.equal(sel.ok, false);
    assert.match(sel.ok ? "" : sel.error, /es/);
    assert.match(sel.ok ? "" : sel.error, /de, fr/);
  });

  it("rejects the source locale", () => {
    const sel = selectTargetLocale([app, admin], "en");
    assert.equal(sel.ok, false);
    assert.match(sel.ok ? "" : sel.error, /source locale/);
  });
});

describe("findMissingKeys — keys the target file does not have yet", () => {
  it("finds keys that are absent or empty in the target, and nothing else", () => {
    const b = bundle(
      "locales",
      { common: { save: "Save", cancel: "Cancel", close: "Close" }, title: "Hello", unused: "" },
      { fr: { common: { save: "Enregistrer", cancel: "   " } } },
    );

    const missing = findMissingKeys(b, b.targets[0]!);

    assert.deepEqual(missing, [
      { keyPath: "common.cancel", oldValue: null, newValue: "Cancel", status: "added" },
      { keyPath: "common.close", oldValue: null, newValue: "Close", status: "added" },
      { keyPath: "title", oldValue: null, newValue: "Hello", status: "added" },
    ]);
  });

  it("returns every source key for a brand-new, empty locale file", () => {
    const b = bundle("locales", { a: "A", nested: { b: "B" } }, { fr: {} });
    assert.deepEqual(
      findMissingKeys(b, b.targets[0]!).map((k) => k.keyPath),
      ["a", "nested.b"],
    );
  });

  it("looks under the target's own root key for locale-wrapped files", () => {
    // {"en": {...}} source, {"fr": {...}} target — keyPaths stay in source form.
    const b = bundle("locales", { en: { a: "A", b: "B" } }, { fr: { fr: { a: "A-fr" } } }, true);
    assert.deepEqual(
      findMissingKeys(b, b.targets[0]!).map((k) => k.keyPath),
      ["en.b"],
    );
  });
});

describe("mergeChangedKeys", () => {
  it("keeps source changes as they are and adds missing keys not already changed", () => {
    const changed: ChangedKey[] = [{ keyPath: "a", oldValue: "Old A", newValue: "A", status: "modified" }];
    const missing: ChangedKey[] = [
      { keyPath: "a", oldValue: null, newValue: "A", status: "added" },
      { keyPath: "b", oldValue: null, newValue: "B", status: "added" },
    ];
    assert.deepEqual(mergeChangedKeys(changed, missing), [
      { keyPath: "a", oldValue: "Old A", newValue: "A", status: "modified" },
      { keyPath: "b", oldValue: null, newValue: "B", status: "added" },
    ]);
  });
});
