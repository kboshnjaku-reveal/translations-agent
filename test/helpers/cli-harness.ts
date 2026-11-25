// Shared harness for end-to-end CLI tests: runs the real CLI in a child
// process against a throwaway git repo, with providers pointed at a local fake
// API. No external network traffic.

import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const AGENT_ENTRY = fileURLToPath(new URL("../../agent/index.ts", import.meta.url));
// Full tsx loader (ESM + CJS), as `npm run dev` uses: the ESM-only "tsx/esm"
// breaks dotenv's CommonJS require of its package.json.
const TSX_LOADER = import.meta.resolve("tsx");

export function git(dir: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: dir, stdio: "ignore" });
}

export type FakeApi = { url: string; hits: () => number; close: () => Promise<void> };

export async function startFakeApi(
  respond: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void,
): Promise<FakeApi> {
  let hits = 0;
  const sockets = new Set<Socket>();
  const server = http.createServer((req, res) => {
    if (req.method === "POST") hits += 1;
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => respond(req, body, res));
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

export function jsonError(status: number, body: unknown, headers: Record<string, string> = {}) {
  return (_req: http.IncomingMessage, _body: string, res: http.ServerResponse) => {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  };
}

/** Minimal env so the developer's real keys and settings never leak in. */
export function baseEnv(): NodeJS.ProcessEnv {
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

export type CliRun = { code: number | null; output: string };

export function runCli(
  repo: string,
  env: NodeJS.ProcessEnv,
  opts: {
    args?: string[];
    onOutput?: (soFar: string, kill: (signal: NodeJS.Signals) => void) => void;
    timeoutMs?: number;
  } = {},
): Promise<CliRun> {
  return new Promise((resolve, reject) => {
    // cwd = the target repo, so dotenv never picks up this project's .env.
    const child = spawn(
      process.execPath,
      ["--import", TSX_LOADER, AGENT_ENTRY, "--yes", "--no-web-validate", "--no-html-report", ...(opts.args ?? [])],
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
