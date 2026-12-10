// Test plumbing, not shown on the page: run shell command lines the way an operator types them, in a
// fresh temporary directory, with `omega` resolving to this checkout's built CLI and no credentials.
// Commands run asynchronously, so a server in this process (a health endpoint, a model endpoint) can
// answer them. The transcript masks what changes between runs: loopback ports, run ids and times.
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../../../../../../packages/cli/dist/index.js", import.meta.url));

const MASKS: readonly [RegExp, string][] = [
  [/127\.0\.0\.1:\d+/g, "127.0.0.1:<port>"],
  [/\bport \d+\./g, "port <port>."],
  [/\bomega-worker-\d+\b/g, "omega-worker-<pid>"],
  [/\bdurable_run_[0-9a-f-]{36}\b/g, "durable_run_<id>"],
  [/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z\b/g, "<time>"]
];

export class Shell {
  readonly dir = mkdtempSync(path.join(tmpdir(), "omega-hl2-deploy-"));
  readonly statuses: number[] = [];
  private readonly lines: string[] = [];
  private readonly bin = path.join(this.dir, ".bin");

  constructor() {
    mkdirSync(this.bin);
    const shim = path.join(this.bin, "omega");
    writeFileSync(shim, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(CLI)} "$@"\n`);
    chmodSync(shim, 0o755);
  }

  /** Run one line with `sh -c`; add it and its output to the transcript unless `hidden`. */
  sh(command: string, hidden = false, keep?: RegExp): Promise<{ status: number; output: string }> {
    const env = {
      PATH: `${this.bin}${path.delimiter}${process.env.PATH ?? "/usr/bin:/bin"}`,
      HOME: this.dir,
      OMEGA_NO_UPDATE_CHECK: "1",
      NO_COLOR: "1",
      NODE_NO_WARNINGS: "1",
      TERM: "dumb"
    };
    return new Promise((resolve) => {
      const child = spawn("sh", ["-c", command], { cwd: this.dir, env, stdio: ["ignore", "pipe", "pipe"] });
      let output = "";
      child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
      child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
      child.on("close", (code) => {
        const status = code ?? 1;
        this.statuses.push(status);
        if (!hidden) {
          if (this.lines.length > 0) this.lines.push("");
          this.lines.push(`$ ${mask(command)}`);
          const kept = keep === undefined
            ? output
            : output.split("\n").filter((line) => keep.test(line)).map((line) => line.trim()).join("\n");
          const shown = mask(kept.replace(/\n+$/, ""));
          if (shown.length > 0) this.lines.push(shown);
          if (status !== 0) this.lines.push(`(exit status ${status})`);
        }
        resolve({ status, output });
      });
    });
  }

  write(name: string, text: string): void {
    writeFileSync(path.join(this.dir, name), text);
  }

  get transcript(): string {
    return this.lines.join("\n");
  }

  dispose(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }
}

export function mask(text: string): string {
  return MASKS.reduce((out, [pattern, placeholder]) => out.replace(pattern, placeholder), text);
}

/** A loopback HTTP server answering every request from `handle`, and its base URL. */
export async function serve(handle: (path: string) => { status: number; body: unknown }) {
  const server: Server = createServer((req, res) => {
    const { status, body } = handle(req.url ?? "/");
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  }).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

/** A loopback URL that nothing listens on: a port that was free a moment ago. */
export async function closedUrl(): Promise<string> {
  const { url, close } = await serve(() => ({ status: 200, body: {} }));
  await close();
  return url;
}
