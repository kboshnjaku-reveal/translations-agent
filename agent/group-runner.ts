// Provider-agnostic per-group failure handling. Every provider (OpenAI,
// Anthropic, Anthropic via Bedrock) runs each key group through
// runGroupWithRetry so a failed group is retried and then recorded the same
// way everywhere — never silently skipped, never crashing the whole run.

export type TokenUsage = { inputTokens: number; outputTokens: number };

export type GroupRunOutcome = {
  usage: TokenUsage;
  // Reason the session ended without a (visible) successful commit; null when
  // the run looked healthy. Success itself is decided by the server-side
  // commit signal (committedGroups), never by this field.
  failure: string | null;
};

export const GROUP_MAX_ATTEMPTS = 2;

const NO_COMMIT_REASON = "agent finished without calling commit_bundle";

export async function runGroupWithRetry(opts: {
  groupKey: string;
  committedGroups: ReadonlySet<string>;
  runAttempt: () => Promise<GroupRunOutcome>;
  onAttemptFailed?: (attempt: number, maxAttempts: number, reason: string) => void;
}): Promise<{ committed: boolean; failure: string | null; usage: TokenUsage }> {
  const usage: TokenUsage = { inputTokens: 0, outputTokens: 0 };
  let lastFailure = NO_COMMIT_REASON;

  for (let attempt = 1; attempt <= GROUP_MAX_ATTEMPTS; attempt++) {
    const outcome = await opts.runAttempt();
    usage.inputTokens += outcome.usage.inputTokens;
    usage.outputTokens += outcome.usage.outputTokens;
    if (opts.committedGroups.has(opts.groupKey)) {
      return { committed: true, failure: null, usage };
    }
    lastFailure = outcome.failure ?? NO_COMMIT_REASON;
    opts.onAttemptFailed?.(attempt, GROUP_MAX_ATTEMPTS, lastFailure);
  }

  return { committed: false, failure: lastFailure, usage };
}
