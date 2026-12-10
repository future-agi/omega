import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { renderSubcommandHelp, renderSubcommandHelpRows } from "./cli-subcommand-help.js";

// Isolate the in-process authored-layout case from saved host values. Child bins
// do not inherit Vitest mocks; WHP-001..003/005 use the production masking boundary.
vi.mock("./environment-variable-name.js", () => ({ maskEchoedValue: (text: string) => text, maskJsonDocumentText: (text: string) => text }));

const bin = fileURLToPath(new URL("../dist/index.js", import.meta.url)); // the built bin, as cli-subcommand-help.test.ts runs it
// No tsx loader: import.meta.resolve("tsx") does not resolve in every installed tree (E2B web r4c); the build step already ran.
const modes = [[], ["--internal"], ["--json"], ["--internal", "--json"]] as const;
interface Receipt { text: string; error: string; code: number | null }
async function invoke(root: string, args: readonly string[], protectedValue?: string): Promise<Receipt> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [bin, ...args], {
      cwd: root,
      env: { PATH: process.env.PATH, HOME: path.join(root, "home"), OMEGA_HOME: path.join(root, "home"), OMEGA_BRAIN_DIR: path.join(root, "brain"), NO_COLOR: "1",
        ...(protectedValue === undefined ? {} : { OMEGA_WHP_PASSPHRASE: protectedValue }) },
      stdio: ["ignore", "pipe", "pipe"]
    });
    const out: Buffer[] = [], err: Buffer[] = [];
    let failed = false, expired = false;
    const timer = setTimeout(() => { expired = true; child.kill("SIGKILL"); }, 45_000);
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.once("error", () => { failed = true; });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ text: Buffer.concat(out).toString("utf8"), error: Buffer.concat(err).toString("utf8"), code: failed || expired ? -1 : code });
    });
  });
}
async function fixture(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-whp-"));
  try { await mkdir(path.join(root, "home")); await run(root); }
  finally { await rm(root, { recursive: true, force: true }); }
}
function controls(): string { return "left" + String.fromCodePoint(27) + "]0;title" + String.fromCodePoint(7, 10) + "forged-row" + String.fromCodePoint(9, 0x9b, 0x202e, 0x2028, 0xe0001) + "right"; }
function unsafeCount(text: string): number { return text.match(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}]/gu)?.length ?? 0; }
function safeHelp(result: Receipt, value: string, family: string): void {
  expect(result.code === 0 && result.text.startsWith("omega " + family + " "), "WHP-HELP-NOT-HANDLER").toBe(true);
  expect(unsafeCount(result.text + result.error) === 0 && !result.text.includes(value), "WHP-INERT-OUTPUT").toBe(true);
  expect(!result.text.split("\n").some((line) => line.startsWith("forged-row")), "WHP-NO-FORGED-ROW").toBe(true);
  expect(result.text.includes("Every public command: omega help --all") && result.text.includes("No separate usage line documents"), "WHP-AUTHORED-LAYOUT").toBe(true);
  expect(unsafeCount(value) > 0 && value.includes(String.fromCodePoint(10)), "WHP-PREDECESSOR-NEEDLE-COUNT").toBe(true);
}

describe("WHP", () => {
  it("WHP-001", async () => fixture(async (root) => {
    const value = controls(), target = path.join(root, value);
    // If help dispatch reaches the workflow reader, this is not a valid graph.
    await writeFile(target, "not a workflow");
    const before = JSON.stringify(await readdir(root));
    for (const flags of modes) safeHelp(await invoke(root, ["workflow", "run", target, "--help", ...flags]), value, "workflow");
    expect(JSON.stringify(await readdir(root)) === before, "WHP-HELP-NO-STATE").toBe(true);
  }), 210_000);

  for (const [id, family] of [["WHP-002", "workflow"], ["WHP-003", "memory"]] as const) {
    it(id, async () => fixture(async (root) => {
      const value = controls(), before = JSON.stringify(await readdir(root));
      for (const flags of modes) safeHelp(await invoke(root, [family, "unknown-" + value, path.join(root, value), "--help", ...flags]), value, family);
      expect(JSON.stringify(await readdir(root)) === before, "WHP-UNKNOWN-HELP-NO-STATE").toBe(true);
    }), 210_000);
  }

  it("WHP-004", () => {
    const full = "  omega memory list [--json]\n    Authored detail.\n  omega workflow run <path>";
    const target = { invoked: ["memory", "list", "plain-path"], documented: ["memory", "list"] };
    const expected = 'omega memory list plain-path\n\nNo separate usage line documents "memory list plain-path"; showing "memory list".\n\n  omega memory list [--json]\n    Authored detail.\n\nEvery public command: omega help --all\n';
    expect(renderSubcommandHelp(full, target) === expected && renderSubcommandHelpRows(full, target).join("\n") + "\n" === expected, "WHP-ORDINARY-AUTHORED-BYTES").toBe(true);
    const hostile = { invoked: ["memory", "list", controls(), "other-" + controls()], documented: ["memory", "list"] }, before = JSON.stringify(hostile);
    const rows = renderSubcommandHelpRows(full, hostile);
    expect(rows.every((row) => !row.includes("\n") && unsafeCount(row) === 0) && rows.length === renderSubcommandHelpRows(full, target).length, "WHP-ARGUMENTS-BEFORE-LAYOUT").toBe(true);
    expect(JSON.stringify(hostile) === before && rows.includes("    Authored detail."), "WHP-ORIGINAL-TARGET-AND-REFERENCE").toBe(true);
  });

  it("WHP-005", async () => fixture(async (root) => {
    const value = Array.from({ length: 12 }, (_, i) => String.fromCharCode(97 + i)).join("") + String.fromCodePoint(0x202e) + Array.from({ length: 12 }, (_, i) => String.fromCharCode(110 + i)).join("");
    for (const flags of modes) {
      const result = await invoke(root, ["workflow", "run", value, "--help", ...flags], value);
      expect(result.code === 0 && result.text.includes("[redacted]") && !result.text.includes(value), "WHP-MASK-BEFORE-ESCAPE").toBe(true);
      expect(unsafeCount(result.text + result.error) === 0 && !result.text.includes(value.replace(String.fromCodePoint(0x202e), "\\u202e")), "WHP-NO-PROTECTED-ESCAPED-SPELLING").toBe(true);
    }
  }), 210_000);
});
