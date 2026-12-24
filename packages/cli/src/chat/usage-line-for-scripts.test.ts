import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { chatCommand } from "../chat-command.js";

const scratch = mkdtempSync(path.join(tmpdir(), "omega-usage-line-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** The usage lines of one turn against a server that ends its stream with `usage`. */
async function usageLines(usage: object | undefined, oneShot: boolean): Promise<readonly string[]> {
  const chunk = (delta: object, rest: object = {}): string =>
    `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", choices: [{ index: 0, delta, ...rest }], ...("finish_reason" in rest && usage !== undefined ? { usage } : {}) })}\n\n`;
  const server = http.createServer((request, response) => {
    request.resume().on("end", () => {
      if (request.method === "GET") return void response.writeHead(404).end();
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(chunk({ role: "assistant", content: "hi" }));
      response.end(`${chunk({}, { finish_reason: "stop" })}data: [DONE]\n\n`);
    });
  });
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
  const home = mkdtempSync(path.join(scratch, "home-"));
  let stdout = "";
  try {
    const exitCode = await chatCommand(["--workspace", home, "--backend", "gateway"], {
      env: {
        HOME: home,
        OMEGA_HOME: path.join(home, ".omega"),
        OMEGA_MODEL_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
        OMEGA_MODEL: "stub",
        OMEGA_MODEL_API_KEY: "fake",
      },
      ...(oneShot ? { oneShot: true } : {}),
      stdin: (async function* () {
        yield "hello";
      })(),
      stdout: { write: (text: string) => ((stdout += text), true) },
      stderr: { write: () => true },
      isTty: false,
    });
    expect(exitCode).toBe(0);
    expect(stdout).toContain("hi");
  } finally {
    server.close();
  }
  return stdout.split("\n").filter((line) => line.includes("tok in"));
}

it.each([false, true])(
  "a script gets a usage line only for usage the server reported (one-shot: %s)",
  async (oneShot) => {
    expect(await usageLines(undefined, oneShot)).toEqual([]);
    expect(
      await usageLines({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }, oneShot),
    ).toEqual(["  · 0 tok in · 0 out"]);
    expect(
      await usageLines({ prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 }, oneShot),
    ).toEqual([expect.stringContaining("· 7 tok in · 2 out")]);
  },
  60_000,
);
