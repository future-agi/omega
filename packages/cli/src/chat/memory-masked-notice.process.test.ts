import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

/**
 * The built `omega chat` (line mode) says when a turn's memory writes were masked.
 *
 * A real process on a pipe, with the offline `echo` backend as the scripted model (no model call), and a fresh HOME,
 * OMEGA_HOME and OMEGA_BRAIN_DIR for every run. Echo repeats the message, so the user's message and the reply are both
 * written to memory, and both are masked, and so is the chat's own project note of the turn: 3 masked writes. At
 * c321bea44 the chat printed nothing about it; at 2ac5a1da1 it said "in 2 writes", leaving out the project note.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(here, "../../dist/index.js");
const EMAIL = "ada.lovelace@example.com";
const CARD = ["4111", "1111", "1111", "1111"].join(" ");

const scratch = mkdtempSync(path.join(tmpdir(), "omega-chat-masked-process-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function chat(prompt: string, extra: readonly string[] = []): { status: number | null; out: string } {
  const root = mkdtempSync(path.join(scratch, "run-"));
  const home = path.join(root, "home");
  const workspace = path.join(root, "ws");
  mkdirSync(home);
  mkdirSync(workspace);
  const result = spawnSync(process.execPath, [CLI, "chat", ...extra, "--backend", "echo", "--workspace", workspace, prompt], {
    cwd: workspace,
    encoding: "utf8",
    input: "",
    timeout: 120_000,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
      OMEGA_BRAIN_DIR: path.join(home, "brain"),
      OMEGA_NO_UPDATE_CHECK: "1",
      NO_COLOR: "1",
      FUTURE_AGI_LICENSE_URL: "http://127.0.0.1:9"
    }
  });
  return { status: result.status, out: `${result.stdout}${result.stderr}` };
}

const noticeLines = (text: string) => text.split("\n").filter((line) => line.includes("memory: masked"));

describe.skipIf(!existsSync(CLI))("the built omega chat and masked memory writes", () => {
  it("a message with an e-mail address and a card number: one line with the kinds and the count, and no value in it", () => {
    const run = chat(`Bill ${EMAIL}, card ${CARD}.`);
    expect(run.status, run.out).toBe(0);
    const lines = noticeLines(run.out);
    expect(lines).toEqual(["  memory: masked pii.email, pii.credit-card in 3 writes"]);
    expect(lines.join("\n")).not.toContain("ada.");
    expect(lines.join("\n")).not.toContain("4111");
  }, 150_000);

  it("a message that masks nothing prints no such line", () => {
    const run = chat("Ship the order on Friday.");
    expect(run.status, run.out).toBe(0);
    expect(noticeLines(run.out)).toEqual([]);
  }, 150_000);

  it("--json: the turn record carries memoriesMasked, fields and kinds and no value", () => {
    const run = chat(`Bill ${EMAIL}, card ${CARD}.`, ["--json"]);
    expect(run.status, run.out).toBe(0);
    const turn = run.out.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((record) => typeof record.turn === "number" && "runId" in record) as { memoriesMasked?: { memoryId: string; fields: string[]; kinds: string[] }[] } | undefined;
    expect(turn?.memoriesMasked?.map((entry) => entry.kinds)).toEqual([
      ["pii.email", "pii.credit-card"],
      ["pii.email", "pii.credit-card"],
      ["pii.email", "pii.credit-card"]
    ]);
    // The random id of a record can hold any four digits, so it is checked by its form and left out of the search.
    for (const { memoryId, ...shown } of turn?.memoriesMasked ?? []) {
      expect(memoryId).toMatch(/^mem_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u);
      expect(JSON.stringify(shown)).not.toContain("ada.");
      expect(JSON.stringify(shown)).not.toContain("4111");
    }
  }, 150_000);
});

describe.skipIf(existsSync(CLI))("the built omega chat and masked memory writes (not built)", () => {
  it.skip(`skipped honestly: ${CLI} does not exist; run \`pnpm --filter "@omega/cli..." --sort build\` first`, () => {
    /* The named skip IS the honest report. */
  });
});
