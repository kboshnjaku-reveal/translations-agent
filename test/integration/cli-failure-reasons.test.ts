import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";

// End-to-end: runs the real CLI against a throwaway git repo, with every
// provider pointed at a local fake API that returns the provider's real error
// responses. No external network traffic.

const AGENT_ENTRY = fileURLToPath(new URL("../../agent/index.ts", import.meta.url));
// Full tsx loader (ESM + CJS), as `npm run dev` uses: the ESM-only "tsx/esm"
// breaks dotenv's CommonJS require of its package.json.
const TSX_LOADER = import.meta.resolve("tsx");

const EXIT_STOPPED_EXTERNAL = 4;
const EXIT_SIGTERM = 143;

async function makeRepo(dir: string): Promise<void> {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  await fs.mkdir(path.join(dir, "locales"), { recursive: true });
  await fs.writeFile(path.join(dir, "locales/en.json"), JSON.stringify({ common: { save: "Save" } }, null, 2));
  await fs.writeFile(path.join(dir, "locales/de.json"), JSON.stringify({ common: { save: "Speichern" } }, null, 2));
  git("init", "-q");
  git("-c", "user.email=t@t", "-c", "user.name=t", "add", ".");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
  // Three new source keys → three key groups to translate.
  await fs.writeFile(
    path.join(dir, "locales/en.json"),
    JSON.stringify({ common: { save: "Save", cancel: "Cancel", delete: "Delete", archive: "Archive" } }, null, 2),
  );
}

type FakeApi = { url: string; hits: () => number; close: () => Promise<void> };

async function startFakeApi(
  respond: (res: http.ServerResponse) => void,
): Promise<FakeApi> {
  let hits = 0;
  const sockets = new Set<import("node:net").Socket>();
  const server = http.createServer((req, res) => {
    if (req.method === "POST") hits += 1;
    req.resume();
    req.on("end", () => respond(res));
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    hits: () => hits,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function jsonError(status: number, body: unknown, headers: Record<string, string> = {}) {
  return (res: http.ServerResponse) => {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  };
}

/** Minimal env so the developer's real keys and settings never leak in. */
function baseEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    OPENAI_AGENTS_DISABLE_TRACING: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_ERROR_REPORTING: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  };
}

type CliRun = { code: number | null; output: string };

function runCli(
  repo: string,
  env: NodeJS.ProcessEnv,
  opts: { onOutput?: (soFar: string, kill: (signal: NodeJS.Signals) => void) => void; timeoutMs?: number } = {},
): Promise<CliRun> {
  return new Promise((resolve, reject) => {
    // cwd = the target repo, so dotenv never picks up this project's .env.
    const child = spawn(
      process.execPath,
      ["--import", TSX_LOADER, AGENT_ENTRY, "--yes", "--no-web-validate", "--no-html-report"],
      { cwd: repo, env },
    );
    let output = "";
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      opts.onOutput?.(output, (signal) => child.kill(signal));
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`CLI did not exit within ${opts.timeoutMs ?? 60_000}ms. Output:\n${output}`));
    }, opts.timeoutMs ?? 60_000);
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code: code ?? (signal ? -1 : null), output });
    });
  });
}

async function checkpointExists(repo: string): Promise<boolean> {
  return fs
    .access(path.join(repo, ".translations-agent/state.json"))
    .then(() => true)
    .catch(() => false);
}

describe("CLI — failures from outside the script are named, and stop the run cleanly", () => {
  let repo: string;
  let api: FakeApi | undefined;

  beforeEach(async () => {
    repo = await fs.mkdtemp(path.join(os.tmpdir(), "cli-failure-reasons-"));
    await makeRepo(repo);
  });

  afterEach(async () => {
    await api?.close();
    api = undefined;
    await fs.rm(repo, { recursive: true, force: true });
  });

  it("OpenAI: an invalid API key stops the run after the first request and says why", async () => {
    api = await startFakeApi(
      jsonError(401, {
        error: { message: "Incorrect API key provided: sk-fake.", type: "invalid_request_error", param: null, code: "invalid_api_key" },
      }),
    );

    const run = await runCli(repo, { ...baseEnv(), OPENAI_API_KEY: "sk-fake", OPENAI_BASE_URL: `${api.url}/v1` });

    assert.equal(run.code, EXIT_STOPPED_EXTERNAL, run.output);
    assert.match(run.output, /LOGIN \/ CREDENTIALS \(outside the script\): 401 Incorrect API key provided/);
    assert.match(run.output, /re-run/i);
    assert.equal(api.hits(), 1, "no retries and no further key groups after a login failure");
    assert.equal(await checkpointExists(repo), true);
  });

  it("Anthropic: an invalid API key is reported as such, not as a timeout", async () => {
    api = await startFakeApi(
      jsonError(401, { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }),
    );

    const started = Date.now();
    const run = await runCli(repo, { ...baseEnv(), ANTHROPIC_API_KEY: "sk-ant-fake", ANTHROPIC_BASE_URL: api.url });

    assert.equal(run.code, EXIT_STOPPED_EXTERNAL, run.output);
    assert.match(run.output, /LOGIN \/ CREDENTIALS \(outside the script\): Invalid API key/);
    assert.doesNotMatch(run.output, /timed out/);
    assert.ok(Date.now() - started < 30_000, "must not wait for the 30s turn timeout");
  });

  it("Bedrock: an expired AWS session is reported as such", async () => {
    api = await startFakeApi(
      jsonError(
        403,
        { message: "The security token included in the request is expired" },
        { "x-amzn-ErrorType": "ExpiredTokenException:http://internal.amazon.com/coral/com.amazon.coral.service/" },
      ),
    );

    const run = await runCli(repo, {
      ...baseEnv(),
      CLAUDE_CODE_USE_BEDROCK: "1",
      ANTHROPIC_BEDROCK_BASE_URL: api.url,
      AWS_REGION: "us-east-1",
      AWS_ACCESS_KEY_ID: "AKIAFAKEFAKEFAKEFAKE",
      AWS_SECRET_ACCESS_KEY: "fake",
      AWS_SESSION_TOKEN: "fake",
    });

    assert.equal(run.code, EXIT_STOPPED_EXTERNAL, run.output);
    assert.match(run.output, /LOGIN \/ CREDENTIALS \(outside the script\): .*security token included in the request is expired/);
  });

  it("a run killed from outside says so, and the next run reports it before resuming", async () => {
    // A provider that never answers: the run is mid-group when it is killed.
    api = await startFakeApi(() => {});
    const env = { ...baseEnv(), OPENAI_API_KEY: "sk-fake", OPENAI_BASE_URL: `${api.url}/v1` };

    let killed = false;
    const first = await runCli(repo, env, {
      onOutput: (soFar, kill) => {
        if (!killed && /translating/.test(soFar)) {
          killed = true;
          setTimeout(() => kill("SIGTERM"), 300);
        }
      },
    });

    assert.equal(first.code, EXIT_SIGTERM, first.output);
    assert.match(first.output, /stopped from outside/i);
    assert.match(first.output, /SIGTERM/);
    assert.equal(await checkpointExists(repo), true);

    await api.close();
    api = await startFakeApi(
      jsonError(401, { error: { message: "Incorrect API key provided.", type: "invalid_request_error", param: null, code: "invalid_api_key" } }),
    );
    const second = await runCli(repo, { ...env, OPENAI_BASE_URL: `${api.url}/v1` });

    assert.match(second.output, /previous run .*SIGTERM/i);
  });
});
