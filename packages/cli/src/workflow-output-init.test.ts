import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { initCommand } from "./init-command.js";

// The real init command and filesystem, with deterministic non-network planning.
// WDB covers real masking; these tests isolate the optional writer contract.
vi.mock("./environment-variable-name.js", () => ({ maskEchoedValue: (text: string) => text, maskJsonDocumentText: (text: string) => text }));
vi.mock("./scaffold-dependencies.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./scaffold-dependencies.js")>();
  return { ...actual, scaffoldDependencyPlan: () => ({
    rootPackage: "@omega/core", packageManager: "pnpm", dependencies: { "@omega/core": "file:../core" },
    overrides: {}, linksLocalCheckout: true,
    warnings: ["warning-left" + String.fromCodePoint(27, 10, 0x202e) + "warning-right"]
  }) };
});

function writer(channel: string) {
  return { channel, kind: "default", text: "", calls: 0, write(chunk: string) { this.text += chunk; this.calls += 1; } };
}
function unsafeCount(text: string): number { return text.match(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}]/gu)?.length ?? 0; }
async function captured(args: readonly string[]) {
  // Deliberately contradictory metadata on both writers, including a fake tag.
  const stdout = writer("stderr"), stderr = writer("stdout");
  let leaked = 0;
  const out = vi.spyOn(process.stdout, "write").mockImplementation(() => { leaked += 1; return true; });
  const err = vi.spyOn(process.stderr, "write").mockImplementation(() => { leaked += 1; return true; });
  try { return { code: await initCommand(args, { stdout, stderr, pnpmVersion: () => "10.12.1" }), stdout, stderr, leaked }; }
  finally { out.mockRestore(); err.mockRestore(); }
}
function receipt(text: string): { targetDir: string; action: string } {
  try { return JSON.parse(text); } catch { throw new Error("WOU-INIT-JSON"); }
}

describe("WOU-INIT", () => {
  it("WOU-006", async () => {
    const result = await captured(["--help"]);
    expect(result.code === 0 && result.stdout.calls > 0 && result.stdout.text.startsWith("omega init "), "WOU-INIT-HELP-WRITER").toBe(true);
    expect(result.stderr.calls === 0 && result.leaked === 0 && unsafeCount(result.stdout.text) === 0, "WOU-INIT-HELP-NO-LEAK").toBe(true);
  });

  for (const [id, flags] of [["WOU-007", []], ["WOU-008", ["--json"]]] as const) {
    it(id, async () => {
      const root = await mkdtemp(path.join(tmpdir(), "omega-wou-"));
      const target = path.join(root, "project-" + String.fromCodePoint(0x202e) + "tail");
      try {
        const result = await captured(["--dir", target, "--name", "Demo", "--id", "demo", "--sandbox", "none", ...flags]);
        expect(result.code === 0 && result.stdout.calls > 0 && result.leaked === 0, "WOU-INIT-RECEIPT-WRITER").toBe(true);
        expect(unsafeCount(result.stdout.text) === 0 && unsafeCount(result.stderr.text) === 0, "WOU-INIT-INERT-WRITERS").toBe(true);
        if (flags.length === 0) {
          expect(result.stdout.text.startsWith("Created demo in ") && result.stderr.calls > 0 && result.stderr.text.startsWith("Warning: "), "WOU-INIT-HUMAN-AND-WARNING").toBe(true);
          expect(!result.stdout.text.includes("warning-left") && !result.stderr.text.includes("Created demo in "), "WOU-INIT-WRITER-CHANNELS").toBe(true);
        } else {
          const shown = receipt(result.stdout.text);
          expect(shown.targetDir === target && shown.action === "init" && result.stderr.calls === 0, "WOU-INIT-JSON-CONTRACT").toBe(true);
        }
        const spec = await readFile(path.join(target, "omega.agent.json"), "utf8");
        expect(spec.length > 0 && unsafeCount(target) > 0, "WOU-INIT-ORIGINAL-FILESYSTEM-TARGET").toBe(true);
      } finally { await rm(root, { recursive: true, force: true }); }
    }, 120_000);
  }
});
