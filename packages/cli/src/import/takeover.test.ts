import { describe, expect, it } from "vitest";
import { importAgentsScanText } from "../chat/auth-actions.js";
import { describeImportAction } from "./import-plan.js";
import { collectLocalAgentImportables, scanLocalAgents } from "./local-agent-scan.js";
import { importedServerNotes, mcpSettingsEntry, normalizeMcpServer } from "./mcp-normalize.js";
import { parseSettingsJson } from "./read-helpers.js";
import { decodeSettingsText, fixtureScanFs } from "./scan-fs.js";
import { carriesKey, serverCarriesKey, shownAddress, shownCommand } from "./settings-secrets.js";
import {
  readClaudeDesktopImportables,
  readOpenCodeImportables,
  readVsCodeImportables,
  readWindsurfImportables,
} from "./editor-readers.js";
import path from "node:path";

const HOME = path.join(path.sep, "home", "sam");
const at = (...parts: string[]): string => path.join(HOME, ...parts);
/** A key-shaped placeholder that no secret scanner takes for a real one. */
const FAKE_KEY = ["sk", "placeholder", "value"].join("-");
const LONG_KEY = "a1b2c3d4".repeat(4);
const context = { env: { REGION_SET: "us" }, home: HOME, workspaceRoot: at("app") };

describe("settings files of other tools", () => {
  it("reads comments, a comma before a bracket and text that only looks like a comment", () => {
    expect(
      parseSettingsJson(
        '{\n // servers\n "a": "https://x/y", /* b */ "b": [1, 2,],\n "c": ",}",\n}',
      ),
    ).toEqual({ a: "https://x/y", b: [1, 2], c: ",}" });
  });

  it("names the place of a fault and never quotes the file", () => {
    const broken = `{\n  "mcpServers": {\n    "a": { "env": { "T": "${FAKE_KEY}" "U": "x" } }\n  }\n}`;
    let message = "";
    try {
      parseSettingsJson(broken);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/^not valid JSON at line 3, column \d+$/);
  });

  it("reads the encodings Windows editors write", () => {
    const text = '{"a":"\u00e9"}';
    expect(decodeSettingsText(Buffer.from(`\ufeff${text}`, "utf8"))).toBe(text);
    expect(decodeSettingsText(Buffer.from(`\ufeff${text}`, "utf16le"))).toBe(text);
    expect(decodeSettingsText(Buffer.from(`\ufeff${text}`, "utf16le").swap16())).toBe(text);
  });

  it("says which file was not read, in the scan and beside what was", () => {
    const fs = fixtureScanFs(path.sep, {
      [at(".cursor", "mcp.json")]: '{ "mcpServers": { ',
      [at(".cursorrules")]: "Be brief.",
    });
    const cursor = scanLocalAgents({ home: HOME, fs, env: {} }).agents.filter(
      (agent) => agent.id === "cursor",
    );
    const text = importAgentsScanText(cursor, {});
    expect(text).toContain("1 instruction file");
    expect(text).toContain(`${at(".cursor", "mcp.json")} was not read: not valid JSON at line 1`);
  });
});

describe("what a server's settings mean in Omega", () => {
  it("translates references, keeps the ones that are not set, and leaves plain text alone", () => {
    const server = normalizeMcpServer(
      "s",
      {
        command: "node",
        args: ["${userHome}/x.js", "${workspaceFolder}", "${REGION:-eu}", "$HOME"],
        env: {
          TOKEN: "${env:TEAM_TOKEN}",
          SAME: "${SAME}",
          ASKED: "${input:asked}",
          MODE: "fast$",
        },
      },
      context,
    )!;
    expect(server.args).toEqual([`${HOME}/x.js`, at("app"), "eu", "$HOME"]);
    expect(server.env).toEqual({ TOKEN: "${TEAM_TOKEN}", SAME: "", ASKED: "", MODE: "fast$" });
    expect(server.needs).toEqual(["TEAM_TOKEN", "SAME", "ASKED"]);
  });

  it("says which variables it put in, and puts in none for a server of the folder", () => {
    const raw = {
      command: "npx",
      args: ["${TEAM_TOKEN}", "${TEAM_TOKEN:-x}", "Authorization:${OWN}", "${REGION:-eu}"],
      env: { A: "${TEAM_TOKEN}", B: "Bearer ${TEAM_TOKEN}", OWN: "1" },
    };
    const set = { ...context, env: { TEAM_TOKEN: "t" } };
    const own = normalizeMcpServer("s", raw, set)!;
    expect(own).toMatchObject({
      filled: ["TEAM_TOKEN"],
      args: ["t", "t", "Authorization:${OWN}", "eu"],
    });
    expect(own.needs).toBeUndefined();
    expect(own.written).toMatchObject(raw);
    expect(normalizeMcpServer("s", raw, { ...set, fromFolder: true })).toMatchObject({
      args: ["${TEAM_TOKEN}", "${TEAM_TOKEN}", "Authorization:${OWN}", "eu"],
      env: { A: "${TEAM_TOKEN}", B: "Bearer ${TEAM_TOKEN}", OWN: "1" },
      unfilled: ["TEAM_TOKEN"],
    });
  });

  it("reads a key in a header from its variable when the server is reached", () => {
    const bearer = normalizeMcpServer(
      "s",
      {
        url: "https://a.example/mcp",
        headers: { Authorization: "Bearer ${TEAM_TOKEN}", "X-Team": "7" },
      },
      context,
    )!;
    expect(mcpSettingsEntry(bearer)).toEqual({
      name: "s",
      trusted: false,
      url: "https://a.example/mcp",
      transport: "auto",
      authTokenEnv: "TEAM_TOKEN",
      headers: { "X-Team": "7" },
    });
    const own = normalizeMcpServer(
      "s",
      { url: "https://a.example/mcp", headers: { "X-Api-Key": "{env:TEAM_TOKEN}" } },
      context,
    )!;
    expect(own).toMatchObject({ authTokenEnv: "TEAM_TOKEN", authHeader: "X-Api-Key" });
  });

  it("reads Codex's and OpenCode's own spellings, and keeps a switched-off server off", () => {
    expect(
      normalizeMcpServer("c", {
        url: "https://a.example",
        bearer_token_env_var: "T",
        http_headers: { A: "b" },
        env_http_headers: { C: "D" },
        enabled: false,
      }),
    ).toMatchObject({ authTokenEnv: "T", headers: { A: "b", C: "${D}" }, enabled: false });
    const local = normalizeMcpServer("o", {
      type: "local",
      command: ["npx", "-y", "x"],
      environment: { A: "1" },
    })!;
    expect(local).toMatchObject({ command: "npx", args: ["-y", "x"], env: { A: "1" } });
    expect(mcpSettingsEntry({ ...local, enabled: false }).enabled).toBe(false);
  });

  it("leaves a server of another project out", () => {
    const fs = fixtureScanFs(path.sep, {
      [at(".claude.json")]: JSON.stringify({
        mcpServers: { mine: { command: "a" } },
        projects: {
          [at("app")]: { mcpServers: { here: { command: "b" } } },
          [at("other")]: { mcpServers: { elsewhere: { command: "c" } } },
        },
      }),
    });
    const names = (workspaceRoot?: string): string[] =>
      collectLocalAgentImportables({
        home: HOME,
        fs,
        env: {},
        ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
      })[0]!.mcpServers.map((server) => server.name);
    expect(names(at("app"))).toEqual(["here", "mine"]);
    expect(names()).toEqual(["elsewhere", "here", "mine"]);
  });
});

describe("the word about keys", () => {
  it("tells a key from a path, a reference, a switch and a number", () => {
    expect(carriesKey("API_KEY", "abc12345")).toBe(true);
    expect(carriesKey("ANY", FAKE_KEY)).toBe(true);
    for (const [name, value] of [
      ["KEY_FILE", "/etc/keys/a.pem"],
      ["KEY_FILE", "C:\\keys\\a.pem"],
      ["TOKEN", "${TOKEN}"],
      ["AUTH", "true"],
      ["MAX_TOKENS", "4096"],
      ["DIR", "/srv/some/really/long/folder/name/1"],
    ] as const) {
      expect(carriesKey(name, value), `${name}=${value}`).toBe(false);
    }
  });

  it("shows the host of an address and the program of a command, nothing after them", () => {
    for (const [url, shown] of [
      ["https://u:pw@a.example:8443/mcp?api_key=abc", "https://a.example:8443"],
      ["https://abc@a.example", "https://a.example"],
      ["https://${env:HOST}/s/${KEY}", "https://${env:HOST}"],
      ["https://u:p/w@a.example", "(address not shown)"],
      [`https://${LONG_KEY}.a.example/mcp`, "(address not shown)"],
    ] as const)
      expect(shownAddress(url), url).toBe(shown);
    const isFile = (file: string): boolean => file === "C:\\Program Files\\node.exe";
    expect(shownCommand("C:\\Program Files\\node.exe", isFile)).toBe("C:\\Program Files\\node.exe");
    expect(shownCommand("npx -y x --token abc", isFile)).toBe("npx");
    expect(shownCommand("API_KEY=abc npx x", isFile)).toBe("(command not shown)");
  });

  it("finds a key in every place a server's settings can hold one", () => {
    for (const args of [
      ["--token", "abc"],
      ["--env=API_KEY=abc"],
      ["--header", "Authorization: Bearer abc"],
      ["--header=Authorization:abc"],
      [LONG_KEY],
      ["-c", "export API_KEY=abc; exec x"],
      ['{"api_key":"abc"}'],
      ["${API_KEY:-abc}"],
    ])
      expect(serverCarriesKey({ args }), args.join(" ")).toBe(true);
    for (const url of [
      "https://a.example/mcp?api_key=abc",
      `https://a.example/s/${LONG_KEY.slice(0, 16)}/mcp`,
      "https://abc@a.example/mcp",
      "https://u:pw@a.example/mcp",
    ])
      expect(serverCarriesKey({ url }), url).toBe(true);
    for (const args of [
      ["--dir", "/srv"],
      ["-y", "@modelcontextprotocol/server-filesystem@2025.11.25"],
      ["--env=API_KEY=${env:API_KEY}", "--token", "${T}", "Authorization: Bearer ${T}"],
      ["run", "-i", "--rm", "ghcr.io/a/auth-server:latest"],
      ["${API_KEY:-none}", "${REGION:-eu}"],
      ["https://auth.a.example:8443/v1/mcp", "--max-tokens=4096"],
    ])
      expect(serverCarriesKey({ args }), args.join(" ")).toBe(false);
    expect(serverCarriesKey({ url: "https://u:${PW}@a.example/s/${KEY}" })).toBe(false);
    const line = describeImportAction({
      kind: "mcpServer",
      agentId: "cursor",
      trusted: false,
      server: { name: "s", transport: "http", url: "https://a.example?token=abc" },
    });
    expect(line).not.toContain("abc");
  });

  it("names the servers whose keys were copied, the missing variables with one next step, and what stays off", () => {
    const servers = [
      { name: "a", transport: "stdio" as const, command: "a", env: { API_KEY: "abc12345" } },
      {
        name: "b",
        transport: "stdio" as const,
        command: "b",
        env: { TOKEN: "" },
        needs: ["TOKEN"],
      },
      { name: "c", transport: "stdio" as const, command: "c", enabled: false as const },
    ];
    const text = importedServerNotes(servers, "/srv/omega/config.json", "linux").join("\n");
    expect(text).toContain("settings of a were copied to /srv/omega/config.json");
    expect(text).toContain("b (TOKEN)");
    expect(text).toContain("/mcp key TOKEN");
    expect(text).toContain("omega mcp enable c");
    expect(text).not.toContain("abc12345");
    expect(importedServerNotes(servers, "x", "win32").join("\n")).toContain("setx TOKEN");
    expect(importedServerNotes([], "x")).toEqual([]);
  });
});

describe("Claude Desktop, VS Code, Windsurf and OpenCode", () => {
  const one = JSON.stringify({ mcpServers: { s: { command: "x" } } });
  const names = (bundle: { mcpServers: readonly { name: string }[] }): string[] =>
    bundle.mcpServers.map((server) => server.name);

  it("finds Claude Desktop on each system, and its Windows Store copy", () => {
    const places = {
      darwin: at("Library", "Application Support", "Claude"),
      linux: at(".config", "Claude"),
      win32: at("AppData", "Roaming", "Claude"),
    } as const;
    for (const [platform, dir] of Object.entries(places)) {
      const fs = fixtureScanFs(path.sep, { [path.join(dir, "claude_desktop_config.json")]: one });
      expect(
        names(
          readClaudeDesktopImportables({ home: HOME, fs, platform: platform as NodeJS.Platform }),
        ),
        platform,
      ).toEqual(["s"]);
    }
    const store = at(
      "AppData",
      "Local",
      "Packages",
      "Claude_x1",
      "LocalCache",
      "Roaming",
      "Claude",
      "claude_desktop_config.json",
    );
    expect(
      names(
        readClaudeDesktopImportables({
          home: HOME,
          fs: fixtureScanFs(path.sep, { [store]: one }),
          platform: "win32",
        }),
      ),
    ).toEqual(["s"]);
  });

  it("follows a moved APPDATA", () => {
    const moved = path.join(path.sep, "moved");
    const fs = fixtureScanFs(path.sep, {
      [path.join(moved, "Code", "User", "mcp.json")]: '{ "servers": { "s": { "command": "x" } }, }',
    });
    expect(
      names(
        readVsCodeImportables({
          home: HOME,
          fs,
          env: { APPDATA: moved },
          homeExplicit: false,
          platform: "win32",
        }),
      ),
    ).toEqual(["s"]);
  });

  it("reads Windsurf's servers and global rules, and OpenCode's servers, instructions and model", () => {
    const windsurf = readWindsurfImportables({
      home: HOME,
      platform: "linux",
      fs: fixtureScanFs(path.sep, {
        [at(".codeium", "windsurf", "mcp_config.json")]:
          '{ "mcpServers": { "s": { "serverUrl": "https://a.example/mcp" } } }',
        [at(".codeium", "windsurf", "memories", "global_rules.md")]: "Be brief.",
      }),
    });
    expect(windsurf.mcpServers[0]).toMatchObject({ name: "s", url: "https://a.example/mcp" });
    expect(windsurf.instructions).toHaveLength(1);
    const opencode = readOpenCodeImportables({
      home: HOME,
      platform: "linux",
      fs: fixtureScanFs(path.sep, {
        [at(".config", "opencode", "opencode.jsonc")]:
          '{ // mine\n "model": "anthropic/some-model", "mcp": { "s": { "type": "local", "command": ["x", "y"] } } }',
        [at(".config", "opencode", "AGENTS.md")]: "Be brief.",
      }),
    });
    expect(opencode.mcpServers[0]).toMatchObject({ name: "s", command: "x", args: ["y"] });
    expect(opencode.modelPref).toMatchObject({ provider: "anthropic", model: "some-model" });
    expect(opencode.instructions).toHaveLength(1);
  });
});
