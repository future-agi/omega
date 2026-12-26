import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mcpCommand } from "./mcp-command.js";

let home: string;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-mcp-settings-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

async function add(): Promise<{ code: number; text: string }> {
  let text = "";
  const code = await mcpCommand(["add", "files", "npx", "server"], {
    env: { OMEGA_HOME: home },
    stdout: (part) => {
      text += part;
    },
  });
  return { code, text };
}

describe("omega mcp add and the settings file it changes", () => {
  it("leaves a settings file that is not valid JSON as it is, and says which file to correct", async () => {
    const file = path.join(home, "config.json");
    const written = '{ "model": "mine", "mcpServers": [ { "name": "a", "command": "b" } ';
    writeFileSync(file, written);
    const { code, text } = await add();
    expect(code).toBe(1);
    expect(text).toBe(
      `${file} is not valid JSON, so nothing was written: unexpected end of JSON input: a closing }, ] or " is missing. Correct that file, then run this again.\n`,
    );
    expect(readFileSync(file, "utf8")).toBe(written);
  });

  it("keeps the other settings of a file saved with a byte order mark", async () => {
    const file = path.join(home, "config.json");
    writeFileSync(
      file,
      '\ufeff{ "model": "mine", "mcpServers": [ { "name": "a", "command": "b" } ] }',
    );
    expect((await add()).code).toBe(0);
    const settings = JSON.parse(readFileSync(file, "utf8")) as {
      model: string;
      mcpServers: { name: string }[];
    };
    expect(settings.model).toBe("mine");
    expect(settings.mcpServers.map((server) => server.name)).toEqual(["a", "files"]);
  });
});
