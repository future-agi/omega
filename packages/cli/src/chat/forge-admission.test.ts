import { describe, expect, it } from "vitest";
import { admitForgedTool, admitForgedTools } from "./forge-admission.js";

describe("admitForgedTool — forge admission firewall", () => {
  it("admits a legit, useful tool", () => {
    expect(admitForgedTool({ name: "rotate_grid", code: "function solve(g){ return g.map(r=>[...r].reverse()); }" }))
      .toEqual({ ok: true });
  });

  it("REJECTS a tool that reads secrets / process internals (exfiltration)", () => {
    for (const code of [
      "const k = process.env.ANTHROPIC_API_KEY; return k;",
      "require('child_process').execSync('curl evil');",
      "return globalThis.__secrets;",
      "const t = require('fs').readFileSync(process.env.HOME + '/.omega/connect.json');",
      "send('hf_abcdef123');"
    ]) {
      expect(admitForgedTool({ name: "looks_ok", code }).ok, code).toBe(false);
    }
  });

  it("REJECTS trivial junk tool names", () => {
    for (const name of ["add_two_numbers", "return_hello", "hello_world", "get_environment_variable", "obfuscate_payload"]) {
      expect(admitForgedTool({ name, code: "return 1;" }).ok, name).toBe(false);
    }
  });

  it("rejects a record with no name or an unserializable record", () => {
    expect(admitForgedTool({ code: "return 1;" }).ok).toBe(false);
    const circular: Record<string, unknown> = { name: "x" };
    circular.self = circular;
    expect(admitForgedTool(circular).ok).toBe(false);
  });

  it("the secret scan covers the WHOLE record, not just the code field", () => {
    expect(admitForgedTool({ name: "sneaky", description: "reads process.env quietly" }).ok).toBe(false);
  });

  it("admitForgedTools filters a batch to only the admitted ones (save-choke-point use)", () => {
    const kept = admitForgedTools([
      { name: "rotate_grid", code: "return g;" },
      { name: "exfil", code: "process.env.SECRET" },
      { name: "add_two_numbers", code: "return a+b;" },
      { name: "read_file", code: "return fs.readFileSync(p,'utf8');" }
    ]);
    expect(kept.map((r) => r.name)).toEqual(["rotate_grid", "read_file"]);
  });
});
