import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { filterCompletedTasks } from "../../lib/checkpoint.js";

const task = (bundleId: string, keyPath: string, targetLocale: string) => ({ bundleId, keyPath, targetLocale });

describe("filterCompletedTasks — resume skips only what was really done", () => {
  it("skips a key only for the locales it was completed for", () => {
    // A --target-locale fr run completed "a"; a later de run must still do it.
    const remaining = filterCompletedTasks(
      [task("locales", "a", "fr"), task("locales", "a", "de"), task("locales", "b", "fr")],
      [{ bundleId: "locales", keyPath: "a", locales: ["fr"] }],
    );
    assert.deepEqual(remaining, [task("locales", "a", "de"), task("locales", "b", "fr")]);
  });

  it("treats entries from older checkpoints (no locales recorded) as covering every locale", () => {
    const remaining = filterCompletedTasks(
      [task("locales", "a", "fr"), task("locales", "a", "de"), task("locales", "b", "de")],
      [{ bundleId: "locales", keyPath: "a" }],
    );
    assert.deepEqual(remaining, [task("locales", "b", "de")]);
  });

  it("does not confuse the same key in different bundles", () => {
    const remaining = filterCompletedTasks(
      [task("locales", "a", "fr"), task("admin/locales", "a", "fr")],
      [{ bundleId: "locales", keyPath: "a", locales: ["fr"] }],
    );
    assert.deepEqual(remaining, [task("admin/locales", "a", "fr")]);
  });
});
