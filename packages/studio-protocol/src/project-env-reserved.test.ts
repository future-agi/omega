import { describe, expect, it } from "vitest";
import { parseStudioProjectManifest, StudioProtocolError } from "./index.js";

// A project's env map cannot carry a host-configuration or loader-influencing name. The fixed message names the key and echoes no value.
const RESERVED = [
  "OMEGA_BRIDGE_POSTGRES_PYTHON", "OMEGA_BRIDGE_SERDE_SINGLE_TENANT", "OMEGA_BRIDGE_CHILD_UID", "OMEGA_LAYOUT_H_CHILD_IDENTITY",
  "LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "NODE_OPTIONS", "NODE_PATH", "PYTHONPATH", "GLIBC_TUNABLES"
];
const entry = (extra: Record<string, unknown> = {}) => ({ id: "wf", kind: "workflow", module: "./wf.ts", export: "workflow", ...extra });
function refusal(parse: () => unknown): StudioProtocolError {
  try { parse(); } catch (error) { return error as StudioProtocolError; }
  throw new Error("expected the manifest to be refused");
}

describe("PROJECT-ENV-RESERVED-REFUSED omega.studio.json env map", () => {
  it.each(RESERVED)("refuses %s in the project env, naming the key and no value", (name) => {
    const error = refusal(() => parseStudioProjectManifest({ entries: [], env: { [name]: "secret-marker-value" } }));
    expect(error.details).toEqual({ path: "$.env" });
    expect(error.message).toContain(name);
    expect(error.message).not.toContain("secret-marker-value");
  });

  it.each(RESERVED)("refuses %s in an entry's env", (name) => {
    const manifest = parseStudioProjectManifest({ entries: [entry({ env: { [name]: "secret-marker-value" } })] });
    const first = manifest.entries[0]!;
    expect(first.ok).toBe(false);
    if (first.ok) return;
    expect(first.message).toContain(name);
    expect(first.message).not.toContain("secret-marker-value");
  });

  it("guard: ordinary names are accepted, including ones that only contain a reserved word", () => {
    const env = { OPENAI_API_KEY: "x", MY_OMEGA_SETTING: "x", NODEPATH: "x", MYPYTHON: "x", LDAP_URL: "x" };
    expect(parseStudioProjectManifest({ entries: [], env }).env).toEqual(env);
  });

  it("guard: a dotenv file name is accepted at parse time (its names are checked where the file is read)", () => {
    expect(parseStudioProjectManifest({ entries: [], env: ".env" }).env).toBe(".env");
  });
});
