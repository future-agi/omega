import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadCustomProviders } from "./chat/custom-providers/load.js";
import { loadChatConfig } from "./chat/config.js";
import { readOverlayFile } from "./connect/model-registry-overlay.js";
import { loadEnvFile } from "./cli-env.js";
import { setFeature } from "./features/feature-catalog.js";
import { frameworkCommand } from "./framework-command.js";
import { mcpCommand } from "./mcp-command.js";
import { promptCommand } from "./prompt-command.js";

const encodings: readonly (readonly [string, (text: string) => Buffer])[] = [
  ["UTF-8 with a byte order mark", (text) => Buffer.from(`\uFEFF${text}`)],
  ["UTF-16", (text) => Buffer.from(`\uFEFF${text}`, "utf16le")],
];
const config = {
  backend: "openai",
  model: "gpt-4o-mini",
  mcpServers: [{ name: "mine", command: "node" }],
};

describe("files written by Windows PowerShell or Notepad", () => {
  let dir: string;
  let env: NodeJS.ProcessEnv;
  let configFile: string;
  let previousCwd: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "omega-json-readers-"));
    env = { OMEGA_HOME: path.join(dir, "home"), HOME: dir };
    configFile = path.join(dir, "home", "config.json");
    mkdirSync(path.join(dir, "home"));
    previousCwd = process.cwd();
    process.chdir(dir);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    process.chdir(previousCwd);
    rmSync(dir, { recursive: true, force: true });
  });

  it.each(encodings)(
    "%s: chat settings, MCP servers and models.json are read",
    async (_name, save) => {
      writeFileSync(configFile, save(JSON.stringify(config)));
      expect(loadChatConfig(dir, env)).toMatchObject({ backend: "openai", model: "gpt-4o-mini" });

      let out = "";
      const io = {
        env,
        cwd: dir,
        stdout: (text: string) => {
          out += text;
        },
      };
      expect(await mcpCommand(["list"], io)).toBe(0);
      expect(out).toContain("mine");
      expect(await mcpCommand(["add", "two", "node", "server.js"], io)).toBe(0);
      const saved = JSON.parse(readFileSync(configFile, "utf8"));
      expect(saved).toMatchObject({ backend: "openai", model: "gpt-4o-mini" });
      expect(saved.mcpServers.map((server: { name: string }) => server.name)).toEqual([
        "mine",
        "two",
      ]);

      writeFileSync(path.join(dir, "home", "models.json"), save('{"providers": {}}'));
      expect(readOverlayFile("global", { env })).toMatchObject({ exists: true, errors: [] });
      const provider = { id: "box", label: "Box", baseUrl: "http://127.0.0.1:1/v1", models: ["m"] };
      writeFileSync(
        path.join(dir, "providers.json"),
        save(JSON.stringify({ providers: [provider] })),
      );
      const withProvidersFile = { ...env, OMEGA_PROVIDERS_FILE: path.join(dir, "providers.json") };
      writeFileSync(path.join(dir, "plain.json"), JSON.stringify({ providers: [provider] }));
      expect(loadCustomProviders(withProvidersFile)).toEqual(
        loadCustomProviders({ ...env, OMEGA_PROVIDERS_FILE: path.join(dir, "plain.json") }),
      );
    },
  );

  it.each(encodings)(
    "%s: an agent spec, a .env file and a framework manifest are read",
    async (_name, save) => {
      writeFileSync(
        "omega.agent.json",
        save('{"id": "a", "name": "A", "instructions": "Answer.", "model": "echo"}'),
      );
      const lines: string[] = [];
      vi.spyOn(process.stdout, "write").mockImplementation(
        (chunk) => lines.push(String(chunk)) > 0,
      );
      expect(await promptCommand(["from-spec", "--spec", "omega.agent.json"])).toBe(0);
      writeFileSync(".env", save("BASE_URL=http://127.0.0.1:1\r\nMODEL=m\r\n"));
      expect(await loadEnvFile(".env")).toEqual({ BASE_URL: "http://127.0.0.1:1", MODEL: "m" });
      writeFileSync("bundle.json", save('{"a": 1}'));
      await expect(frameworkCommand(["check", "bundle.json"])).rejects.not.toThrow(/JSON/u);
    },
  );

  it("omega mcp add, list and features leave a settings file with a typing error alone and name the place", async () => {
    const broken =
      '{\n  "backend": "openai",\n  "mcpServers": [{ "name": "mine", "command": "node" }],\n}\n';
    writeFileSync(configFile, broken);
    let out = "";
    const io = {
      env,
      cwd: dir,
      stdout: (text: string) => {
        out += text;
      },
    };
    expect(await mcpCommand(["add", "two", "node", "server.js"], io)).toBe(1);
    expect(out).toMatch(
      /config\.json is not valid JSON, so nothing was written: .*line 4 column 1\): remove the comma before it/u,
    );
    out = "";
    expect(readFileSync(configFile, "utf8")).toBe(broken);
    expect(await mcpCommand(["list"], io)).toBe(0);
    expect(out).toContain("config.json cannot be read");
    expect(out).toContain("line 4 column 1");
    expect(out).not.toContain("No MCP servers configured");
    mkdirSync(path.join(dir, ".omega"));
    writeFileSync(path.join(dir, ".omega", "chat.config.json"), broken);
    expect(() =>
      setFeature("memory", "off", { scope: "project", workspaceRoot: dir, env }),
    ).toThrow(/chat\.config\.json.*line 4 column 1/u);
    expect(readFileSync(path.join(dir, ".omega", "chat.config.json"), "utf8")).toBe(broken);
  });

  it.each([
    ["no bytes", ""],
    ["a line break", "\r\n"],
    ["only a byte order mark", "\uFEFF"],
  ])("omega mcp list and add take a settings file with %s as empty", async (_name, text) => {
    writeFileSync(configFile, text);
    let out = "";
    const io = {
      env,
      cwd: dir,
      stdout: (chunk: string) => {
        out += chunk;
      },
    };
    expect(await mcpCommand(["list"], io)).toBe(0);
    expect(out).toContain("No MCP servers configured");
    expect(await mcpCommand(["add", "two", "node", "server.js"], io)).toBe(0);
    expect(JSON.parse(readFileSync(configFile, "utf8")).mcpServers).toMatchObject([
      { name: "two" },
    ]);
    expect(readdirSync(path.join(dir, "home")).filter((name) => name.includes("corrupt"))).toEqual(
      [],
    );
    writeFileSync(configFile, "[]");
    expect(await mcpCommand(["add", "two", "node", "server.js"], io)).toBe(1);
    expect(out).toMatch(/refusing to overwrite/u);
    expect(readFileSync(configFile, "utf8")).toBe("[]");
  });

  // cmd.exe and PowerShell hand a * to the program as it is typed.
  it.each(["commands", "status"])(
    "omega framework %s finds the manifest a * stands for",
    async (command) => {
      const pattern = ".omega/framework/*/omega.framework.json";
      await expect(frameworkCommand([command, pattern])).rejects.toThrow(
        `omega framework ${command} .omega/framework/<id>/`,
      );
      mkdirSync(path.join(dir, ".omega", "framework", "one"), { recursive: true });
      writeFileSync(path.join(dir, ".omega", "framework", "one", "omega.framework.json"), "{,}");
      expect(existsSync(pattern)).toBe(false);
      await expect(frameworkCommand([command, pattern])).rejects.toThrow(
        /invalid JSON in .*one.omega\.framework\.json/u,
      );
    },
  );
});
