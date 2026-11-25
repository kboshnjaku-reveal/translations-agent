import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runGroupWithRetry, type GroupRunOutcome } from "../../agent/group-runner.js";

const GROUP_KEY = "locales::billing.legal_hold";

/**
 * Builds a scripted attempt sequence. Each step says whether that attempt
 * lands a server-side commit (adds the group to `committedGroups`, as the
 * real onGroupCommitted callback does) and what the provider runner reports.
 */
function scriptedAttempts(
  committedGroups: Set<string>,
  steps: Array<{ commits: boolean; outcome: GroupRunOutcome }>,
) {
  let calls = 0;
  const runAttempt = async (): Promise<GroupRunOutcome> => {
    const step = steps[calls];
    calls += 1;
    if (!step) throw new Error(`unexpected attempt #${calls}`);
    if (step.commits) committedGroups.add(GROUP_KEY);
    return step.outcome;
  };
  return { runAttempt, calls: () => calls };
}

describe("runGroupWithRetry — per-group failure handling shared by all providers", () => {
  it("retries a group whose first attempt did not commit, and succeeds on the second", async () => {
    const committedGroups = new Set<string>();
    const script = scriptedAttempts(committedGroups, [
      { commits: false, outcome: { usage: { inputTokens: 1, outputTokens: 3 }, failure: "turn timed out after 30s without commit_bundle" } },
      { commits: true, outcome: { usage: { inputTokens: 2, outputTokens: 4 }, failure: null } },
    ]);

    const result = await runGroupWithRetry({ groupKey: GROUP_KEY, committedGroups, runAttempt: script.runAttempt });

    assert.equal(script.calls(), 2);
    assert.equal(result.committed, true);
    assert.equal(result.failure, null);
    // Tokens from the failed attempt were still spent and must be counted.
    assert.deepEqual(result.usage, { inputTokens: 3, outputTokens: 7 });
  });

  it("gives up after two attempts and reports the last failure reason", async () => {
    const committedGroups = new Set<string>();
    const script = scriptedAttempts(committedGroups, [
      { commits: false, outcome: { usage: { inputTokens: 0, outputTokens: 0 }, failure: "429 Rate limit reached" } },
      { commits: false, outcome: { usage: { inputTokens: 0, outputTokens: 0 }, failure: "Max turns (5) exceeded" } },
    ]);

    const result = await runGroupWithRetry({ groupKey: GROUP_KEY, committedGroups, runAttempt: script.runAttempt });

    assert.equal(script.calls(), 2);
    assert.equal(result.committed, false);
    assert.equal(result.failure, "Max turns (5) exceeded");
  });

  it("does not retry a group that committed on the first attempt", async () => {
    const committedGroups = new Set<string>();
    const script = scriptedAttempts(committedGroups, [
      { commits: true, outcome: { usage: { inputTokens: 5, outputTokens: 6 }, failure: null } },
    ]);

    const result = await runGroupWithRetry({ groupKey: GROUP_KEY, committedGroups, runAttempt: script.runAttempt });

    assert.equal(script.calls(), 1);
    assert.equal(result.committed, true);
  });

  it("trusts the server-side commit signal over a failure the runner reported", async () => {
    // e.g. the session errored while closing, after commit_bundle already landed.
    const committedGroups = new Set<string>();
    const script = scriptedAttempts(committedGroups, [
      { commits: true, outcome: { usage: { inputTokens: 0, outputTokens: 0 }, failure: "socket hang up" } },
    ]);

    const result = await runGroupWithRetry({ groupKey: GROUP_KEY, committedGroups, runAttempt: script.runAttempt });

    assert.equal(script.calls(), 1);
    assert.equal(result.committed, true);
    assert.equal(result.failure, null);
  });

  it("fails a group the runner thought was healthy if no commit ever landed", async () => {
    const committedGroups = new Set<string>();
    const script = scriptedAttempts(committedGroups, [
      { commits: false, outcome: { usage: { inputTokens: 0, outputTokens: 0 }, failure: null } },
      { commits: false, outcome: { usage: { inputTokens: 0, outputTokens: 0 }, failure: null } },
    ]);

    const result = await runGroupWithRetry({ groupKey: GROUP_KEY, committedGroups, runAttempt: script.runAttempt });

    assert.equal(result.committed, false);
    assert.equal(result.failure, "agent finished without calling commit_bundle");
  });
});
