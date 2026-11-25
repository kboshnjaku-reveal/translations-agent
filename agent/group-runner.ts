// Provider-agnostic per-group failure handling. Every provider (OpenAI,
// Anthropic, Anthropic via Bedrock) runs each key group through
// runGroupWithRetry so a failed group is retried and then recorded the same
// way everywhere — never silently skipped, never crashing the whole run.

import {
  classifyFailure,
  type ClassifiedFailure,
  type FailureCategory,
  type RunFailure,
} from "../lib/failure-classifier.js";

export type TokenUsage = { inputTokens: number; outputTokens: number };

export type GroupRunOutcome = {
  usage: TokenUsage;
  // Why the session ended without a (visible) successful commit, with any
  // structured detail the provider SDK exposed; null when the run looked
  // healthy. Success itself is decided by the server-side commit signal
  // (committedGroups), never by this field.
  failure: RunFailure | null;
};

export const GROUP_MAX_ATTEMPTS = 2;

const NO_COMMIT_REASON = "agent finished without calling commit_bundle";

// Pause before retrying a temporary problem outside the script; an immediate
// retry of a rate limit or a network blip almost always fails the same way.
const RETRY_DELAY_MS: Partial<Record<FailureCategory, number>> = {
  rate_limit: 30_000,
  provider: 15_000,
  network: 10_000,
};

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function runGroupWithRetry(opts: {
  groupKey: string;
  committedGroups: ReadonlySet<string>;
  runAttempt: () => Promise<GroupRunOutcome>;
  /** `retryInMs` is null when no retry follows (attempts exhausted or fatal). */
  onAttemptFailed?: (attempt: number, maxAttempts: number, failure: ClassifiedFailure, retryInMs: number | null) => void;
  sleep?: (ms: number) => Promise<void>;
}): Promise<{ committed: boolean; failure: ClassifiedFailure | null; usage: TokenUsage }> {
  const sleep = opts.sleep ?? realSleep;
  const usage: TokenUsage = { inputTokens: 0, outputTokens: 0 };
  let lastFailure: ClassifiedFailure = classifyFailure({ message: NO_COMMIT_REASON });

  for (let attempt = 1; attempt <= GROUP_MAX_ATTEMPTS; attempt++) {
    const outcome = await opts.runAttempt();
    usage.inputTokens += outcome.usage.inputTokens;
    usage.outputTokens += outcome.usage.outputTokens;
    if (opts.committedGroups.has(opts.groupKey)) {
      return { committed: true, failure: null, usage };
    }
    lastFailure = classifyFailure(outcome.failure ?? { message: NO_COMMIT_REASON });

    // Retrying cannot fix an expired login, an empty quota or a bad model id.
    const retries = attempt < GROUP_MAX_ATTEMPTS && !lastFailure.fatal;
    const delay = retries ? RETRY_DELAY_MS[lastFailure.category] ?? 0 : null;
    opts.onAttemptFailed?.(attempt, GROUP_MAX_ATTEMPTS, lastFailure, delay);
    if (!retries) break;
    if (delay) await sleep(delay);
  }

  return { committed: false, failure: lastFailure, usage };
}
