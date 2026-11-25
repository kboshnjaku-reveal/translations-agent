// --target-locale support: restrict a run to one locale file per bundle, and
// fill in every source key that file does not have yet (a newly added
// language has no git diff to drive the normal "changed keys" queue).

import { getDeep } from "../lib/flatten-json.js";
import type { Bundle, LocaleFile } from "./repository.js";
import type { ChangedKey } from "./git.js";

export type TargetLocaleSelection =
  | { ok: true; locale: string; bundles: Bundle[]; skippedBundles: string[] }
  | { ok: false; error: string };

/**
 * Narrows every bundle to the requested target locale. Bundles without that
 * locale file are dropped (reported in `skippedBundles`). The scanned bundles
 * are not modified.
 */
export function selectTargetLocale(bundles: Bundle[], requested: string): TargetLocaleSelection {
  const wanted = requested.trim().toLowerCase();

  if (bundles.some((b) => b.sourceLocale.toLowerCase() === wanted)) {
    return { ok: false, error: `"${requested}" is the source locale — pass a target locale to translate into.` };
  }

  const selected: Bundle[] = [];
  const skippedBundles: string[] = [];
  let locale: string | undefined;
  for (const b of bundles) {
    const target = b.targets.find((t) => t.locale.toLowerCase() === wanted);
    if (!target) {
      skippedBundles.push(b.id);
      continue;
    }
    locale ??= target.locale;
    selected.push({ ...b, targets: [target] });
  }

  if (!locale) {
    const available = [...new Set(bundles.flatMap((b) => b.targets.map((t) => t.locale)))].sort();
    return {
      ok: false,
      error:
        `No "${requested}" locale file found. Available target locales: ${available.join(", ") || "(none)"}.\n` +
        `To add a new language, create an empty ${requested}.json (containing {}) next to the source locale file.`,
    };
  }

  return { ok: true, locale, bundles: selected, skippedBundles };
}

/**
 * Source keys the target file lacks, or has only as an empty string. Keys are
 * returned in source form (the writer maps a locale-wrapper prefix itself).
 * Source keys with an empty value have nothing to translate and are skipped.
 */
export function findMissingKeys(bundle: Bundle, target: LocaleFile): ChangedKey[] {
  const srcPrefix = `${bundle.sourceLocale}.`;
  const missing: ChangedKey[] = [];
  for (const entry of bundle.sourceFile.entries) {
    if (entry.value.trim() === "") continue;
    const targetKeyPath =
      bundle.localeWrapper && entry.keyPath.startsWith(srcPrefix)
        ? `${target.locale}.${entry.keyPath.slice(srcPrefix.length)}`
        : entry.keyPath;
    const existing = getDeep(target.json, targetKeyPath);
    if (existing === undefined || existing.trim() === "") {
      missing.push({ keyPath: entry.keyPath, oldValue: null, newValue: entry.value, status: "added" });
    }
  }
  return missing;
}

/** Source changes first (unchanged), then missing keys not already covered. */
export function mergeChangedKeys(changed: ChangedKey[], missing: ChangedKey[]): ChangedKey[] {
  const seen = new Set(changed.map((c) => c.keyPath));
  return [...changed, ...missing.filter((m) => !seen.has(m.keyPath))];
}
