// Classifies why a key group failed, so the console can say in plain terms
// whether the cause was outside the script (login expired, quota, network,
// provider outage, bad model id) or the agent itself. Provider-agnostic: the
// runners pass whatever structured detail their SDK exposes, plus the message.

/** What a provider runner knows about a failed attempt. */
export type RunFailure = {
  message: string;
  /** HTTP status, when the SDK exposes it (OpenAI APIError.status). */
  status?: number;
  /** Provider error code, e.g. OpenAI "insufficient_quota". */
  code?: string;
  /** Claude Agent SDK assistant-message error type, e.g. "authentication_failed". */
  sdkErrorType?: string;
};

export type FailureCategory =
  | "auth"
  | "billing"
  | "config"
  | "rate_limit"
  | "network"
  | "provider"
  | "timeout"
  | "agent";

export type ClassifiedFailure = {
  category: FailureCategory;
  label: string;
  /** external = outside the script; unknown = could be either; agent = ours. */
  source: "external" | "unknown" | "agent";
  /** Retrying cannot help — every later group would fail the same way. */
  fatal: boolean;
  message: string;
  /** What the user should do, for fatal failures. */
  hint?: string;
};

const META: Record<FailureCategory, Omit<ClassifiedFailure, "category" | "message">> = {
  auth: {
    label: "LOGIN / CREDENTIALS",
    source: "external",
    fatal: true,
    hint:
      "The API key or login session is missing, invalid or expired. Refresh it (Bedrock: renew your AWS login, " +
      "e.g. `aws sso login`; otherwise check the API key), then re-run the same command.",
  },
  billing: {
    label: "BILLING / QUOTA",
    source: "external",
    fatal: true,
    hint: "The provider account is out of credit or quota. Top it up or raise the limit, then re-run the same command.",
  },
  config: {
    label: "CONFIGURATION",
    source: "external",
    fatal: true,
    hint:
      "The model is not available to this account or region. Check --model / ANTHROPIC_MODEL (on Bedrock it must be " +
      "a Bedrock model id) and AWS_REGION, then re-run the same command.",
  },
  rate_limit: { label: "RATE LIMIT", source: "external", fatal: false },
  network: { label: "NETWORK", source: "external", fatal: false },
  provider: { label: "PROVIDER ERROR", source: "external", fatal: false },
  timeout: { label: "NO RESPONSE", source: "unknown", fatal: false },
  agent: { label: "AGENT", source: "agent", fatal: false },
};

const BILLING_RE = /insufficient_quota|exceeded your current quota|credit balance|billing/i;
const AUTH_RE =
  /invalid api key|incorrect api key|authenticat|unauthori[sz]ed|security token|expiredtoken|token (has )?expired|please run \/login|unrecognizedclient|invalidsignature|accessdenied|not authorized|sso session|could not load credentials/i;
const CONFIG_RE = /model identifier is invalid|\bmodel\b.*\b(does not exist|not found)|invalid model|unknown model/i;
const RATE_LIMIT_RE = /rate limit|rate_limit|too many requests|throttl/i;
const NETWORK_RE = /connection error|econnreset|econnrefused|enotfound|eai_again|etimedout|socket hang up|fetch failed|network/i;
const PROVIDER_RE = /overloaded|internal server error|service unavailable|bad gateway|gateway timeout|server had an error|api error: 5\d\d/i;
const TIMEOUT_RE = /timed out|timeout/i;

function categorize(f: RunFailure): FailureCategory {
  const msg = f.message;

  if (f.status !== undefined) {
    if (f.status === 401 || f.status === 403) return "auth";
    if (f.status === 402) return "billing";
    if (f.status === 404) return "config";
    if (f.status === 429) return f.code === "insufficient_quota" || BILLING_RE.test(msg) ? "billing" : "rate_limit";
    if (f.status >= 500) return "provider";
  }

  switch (f.sdkErrorType) {
    case "authentication_failed":
      return "auth";
    case "billing_error":
      return "billing";
    case "rate_limit":
      return "rate_limit";
    case "server_error":
      return "provider";
    case "invalid_request":
      // Usually a bad model id on Bedrock; otherwise a problem with our request.
      return CONFIG_RE.test(msg) ? "config" : "agent";
  }

  if (BILLING_RE.test(msg)) return "billing";
  if (AUTH_RE.test(msg)) return "auth";
  if (CONFIG_RE.test(msg)) return "config";
  if (RATE_LIMIT_RE.test(msg)) return "rate_limit";
  if (NETWORK_RE.test(msg)) return "network";
  if (PROVIDER_RE.test(msg)) return "provider";
  if (TIMEOUT_RE.test(msg)) return "timeout";
  return "agent";
}

export function classifyFailure(f: RunFailure): ClassifiedFailure {
  const category = categorize(f);
  return { category, ...META[category], message: f.message };
}

/** One-line console form, e.g. "NETWORK (outside the script): Connection error." */
export function formatFailure(f: ClassifiedFailure): string {
  const origin =
    f.source === "external" ? " (outside the script)" : f.source === "unknown" ? " (possibly outside the script)" : "";
  return `${f.label}${origin}: ${f.message}`;
}
