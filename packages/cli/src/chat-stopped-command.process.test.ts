/** One question on the command line, stopped with Ctrl+C while its command runs: the built program and a model of the test's own. */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const cli = resolve(import.meta.dirname, "../bin/omega.mjs");

/** The first answer asks for `command`; Ctrl+C comes as soon as it has written started.txt. */
async function stopped(command: string): Promise<{ stderr: string; file: string; exit: number }> {
  const root = mkdtempSync(join(tmpdir(), "omega-stopped-command-"));
  const event = (delta: object, finish: string | null = null): string =>
    `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  const call = {
    index: 0,
    id: "c1",
    type: "function",
    function: { name: "shell", arguments: JSON.stringify({ command }) },
  };
  const model = createServer((request, response) => {
    request.resume().on("end", () => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(`${event({ tool_calls: [call] })}${event({}, "tool_calls")}data: [DONE]\n\n`);
    });
  });
  try {
    await once(model.listen(0, "127.0.0.1"), "listening");
    writeFileSync(join(root, "file.txt"), "whole");
    const args = ["chat", "--backend", "gateway", "--full-access", "-p", "do it"];
    const chat = spawn(process.execPath, [cli, ...args], {
      cwd: root,
      stdio: ["ignore", "ignore", "pipe"],
      env: {
        PATH: process.env.PATH,
        HOME: root,
        OMEGA_HOME: join(root, ".omega-home"),
        OMEGA_TELEMETRY: "0",
        OMEGA_NO_UPDATE_CHECK: "1",
        OMEGA_MODEL_BASE_URL: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`,
        OMEGA_MODEL: "made-up",
        OMEGA_MODEL_API_KEY: "made-up",
      },
    });
    let stderr = "";
    chat.stderr.setEncoding("utf8").on("data", (text: string) => {
      stderr += text;
    });
    const closed = once(chat, "close");
    for (let tries = 0; tries < 600 && !existsSync(join(root, "started.txt")); tries += 1)
      await new Promise((wait) => setTimeout(wait, 50));
    expect(existsSync(join(root, "started.txt")), stderr).toBe(true);
    chat.kill("SIGINT");
    const [exit] = await closed;
    return { stderr, file: readFileSync(join(root, "file.txt"), "utf8"), exit };
  } finally {
    model.closeAllConnections();
    model.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

const breaks = (cleanUp: string): string =>
  `trap '${cleanUp}; exit 1' TERM; printf broken > file.txt; echo 1 > started.txt; while :; do sleep 0.05; done`;

describe.skipIf(process.platform === "win32")(
  "one question, stopped while its command runs",
  () => {
    it("waits until the file is put back, and says on stderr what it waits for", async () => {
      const { stderr, file, exit } = await stopped(breaks("sleep 0.8; printf whole > file.txt"));
      expect([file, exit]).toEqual(["whole", 130]);
      expect(stderr.split("Stopping the command ...\n")).toHaveLength(2);
    }, 60_000);

    it("says nothing about a command that ends at once", async () => {
      const { stderr, file, exit } = await stopped(breaks("printf whole > file.txt"));
      expect([file, exit]).toEqual(["whole", 130]);
      expect(stderr).not.toContain("Stopping");
    }, 60_000);
  },
);
