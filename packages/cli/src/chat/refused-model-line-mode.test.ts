import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { chatCommand } from "../chat-command.js";
import { withRefusedAddress } from "../model-network-error.js";
import { useOwnOmegaHome } from "./own-omega-home.test-helper.js";

useOwnOmegaHome();

const DIR = mkdtempSync(path.join(tmpdir(), "omega-refused-line-mode-"));
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

const refusedAt = (address: string): TypeError =>
  new TypeError("fetch failed", {
    cause: Object.assign(new Error(`connect ECONNREFUSED ${address}:9100`), {
      code: "ECONNREFUSED",
      address,
      port: 9100,
    }),
  });
const refused: ModelProvider = {
  id: "local-model",
  supports: ["text"],
  async generate() {
    throw refusedAt("127.0.0.1");
  },
};

/** What `omega chat "hi"` prints for a model server that refuses the connection. */
async function oneMessage(...flags: string[]): Promise<string> {
  const out: string[] = [];
  await chatCommand(["hi", "--max-retries", "0", ...flags], {
    stdout: { write: (text: string) => (out.push(text), true) },
    isTty: false,
    provider: refused,
    workspace: DIR,
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
  });
  return out.join("");
}

const jsonLines = (output: string): Record<string, unknown>[] =>
  output
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as Record<string, unknown>);

describe("a refused model server outside the full screen", () => {
  // One run of the command each; the limit is long because the first one also loads the command.
  it("adds the address to the text, after the words `fetch failed`", async () => {
    expect(await oneMessage()).toContain(
      "The message failed: fetch failed: nothing is listening at 127.0.0.1:9100 (connection refused)",
    );
  }, 60_000);

  it("leaves the --json record as it was", async () => {
    const records = jsonLines(await oneMessage("--json")).filter((record) => "recovery" in record);
    expect(records.map((record) => record.error)).toEqual(["fetch failed"]);
  }, 60_000);

  it("leaves the events as they were", async () => {
    const output = await oneMessage("--json", "--events");
    expect(
      jsonLines(output)
        .filter((record) => "error" in record)
        .map((record) => record.error),
    ).toEqual(["fetch failed"]);
    expect(output).not.toContain("nothing is listening");
  }, 60_000);

  it("leaves every other failure as it was", () => {
    expect(withRefusedAddress("fetch failed", refusedAt("192.0.2.1"))).toBe("fetch failed");
    expect(withRefusedAddress("fetch failed", new TypeError("fetch failed"))).toBe("fetch failed");
    expect(withRefusedAddress("stopped", "stopped")).toBe("stopped");
  });
});
