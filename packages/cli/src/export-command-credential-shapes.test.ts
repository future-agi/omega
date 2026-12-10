import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { exportCommand } from "./export-command.js";

// Credential shapes in authored text are refused before anything is written; ordinary words that merely contain
// "secret" or "token" are not. The credential-shaped values are built at run time, never written as literals.
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function run(purpose: string, name = "Helpful Writer") {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "export-shapes-")));
  roots.push(root);
  const definition = path.join(root, "omega-agent.json"), out = path.join(root, "project");
  writeFileSync(definition, JSON.stringify({
    schemaVersion: "omega-workforce-agent/v1", exportedAt: "2026-01-01T00:00:00Z",
    agent: { name, role: "Writing assistant", purpose, responsibilities: ["Keep the meaning."], workMode: "on_demand", examples: [{ prompt: "Hello", response: "Hello there." }] }
  }));
  const printed: string[] = [];
  let code: number;
  try { code = exportCommand(["--definition", definition, "--out", out], { print: (line) => printed.push(line) }) as number; } catch { code = 1; }
  return { code, out, printed: printed.join("\n") };
}

describe("omega export credential shapes", () => {
  const pem = ["-----BEGIN", "RSA", "PRIVATE", "KEY-----"].join(" ").replace("BEGIN RSA PRIVATE KEY", "BEGIN RSA PRIVATE KEY");
  const google = "AIza" + "Q".repeat(35);
  it.each([["a PEM private key block", `Use this: ${pem} abc`], ["a Google API key", `Call with ${google}`]])("refuses %s in authored text and writes nothing", (_label, purpose) => {
    const result = run(purpose);
    expect(result.code).not.toBe(0);
    expect(existsSync(result.out)).toBe(false);
    expect(result.printed).not.toContain(google);
  });
  it.each(["Explain tokenization to new writers.", "Act as a careful secretary."])("exports ordinary prose such as %s", (purpose) => {
    expect(run(purpose, "Secretary").code).toBe(0);
  });
});
