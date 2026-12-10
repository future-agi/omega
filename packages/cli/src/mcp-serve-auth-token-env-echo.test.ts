import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { mcpServeCommand } from "./mcp-serve-command.js";

// `omega mcp serve --http --auth-token-env <the token itself>` refused with the token in the message: the flag takes the
// NAME of the variable that holds it. A value that is not a variable name is no longer printed; a name still is.

const KEY = "sk-proj-Zq3vT8bLm2Xr7Kp1Wn5Yc9Hd4Gf6Js0A";

async function refusal(tokenEnv: string): Promise<{ readonly exit: number; readonly stderr: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-mcp-serve-token-"));
  try {
    const spec = path.join(dir, "agent.json");
    await writeFile(spec, JSON.stringify({ id: "helper", name: "Helper", description: "Answers.", instructions: "Answer.", model: "echo" }));
    const stderr: string[] = [];
    const exit = await mcpServeCommand(["--spec", spec, "--http", "--port", "0", "--auth-token-env", tokenEnv], {
      stdout: () => undefined,
      stderr: (text) => stderr.push(text),
      env: {}
    });
    return { exit, stderr: stderr.join("") };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("omega mcp serve --auth-token-env", () => {
  it("does not print a token passed where the variable name belongs", async () => {
    const result = await refusal(KEY);
    expect(result.exit).toBe(1);
    expect(result.stderr).toContain("omega mcp serve: --auth-token-env ");
    expect(result.stderr).toContain(" names an empty or unset variable.");
    expect(result.stderr).not.toContain(KEY);
  });

  it("still names an unset variable", async () => {
    const result = await refusal("OMEGA_MCP_TOKEN_UNSET");
    expect(result.exit).toBe(1);
    expect(result.stderr).toContain("omega mcp serve: --auth-token-env OMEGA_MCP_TOKEN_UNSET names an empty or unset variable.\n");
  });
});
