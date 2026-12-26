/** `omega mcp` on a settings file a person or another tool wrote by hand: nothing in it may disappear. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pickChatConfig } from "./chat/config.js";
import { keepsChangedMcpTools } from "./chat/mcp-earlier-servers.js";
import { collectDoctorChecks } from "./doctor/doctor-command.js";
import { configuredServerNames, mcpCommand } from "./mcp-command.js";
import { withMcpServers, writtenMcpServers } from "./mcp-written-servers.js";

let home: string;
let file: string;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-mcp-written-"));
  file = path.join(home, "config.json");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const write = (settings: unknown): void => writeFileSync(file, JSON.stringify(settings, null, 2));
const settings = () => JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;

async function mcp(...args: string[]) {
  let stdout = "";
  let stderr = "";
  const code = await mcpCommand(args, {
    env: { OMEGA_HOME: home, HOME: home },
    cwd: home,
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  });
  return { code, stdout, stderr };
}

/** The forms Claude Code, Cursor, Gemini CLI, OpenCode and Codex write, and an entry no program can read. */
const MAP = {
  files: { command: "npx", args: ["-y", "files-server"], env: { LEVEL: 3 }, note: "mine" },
  local: { command: ["npx", "local-server"], environment: { MODE: "fast" } },
  search: { httpUrl: "https://search.example.com/mcp", http_headers: { "X-Team": "a" } },
  events: { type: "sse", url: "https://events.example.com/sse", disabled: true },
  either: { url: "https://either.example.com/mcp", trusted: true, enabledTools: ["find"] },
  broken: { program: "npx" },
};

describe("a map of servers, as other tools write it", () => {
  it("is read by the commands and by the chat", async () => {
    write({ model: "mine", mcpServers: MAP });
    const { code, stdout, stderr } = await mcp("list", "--json");
    expect(code).toBe(0);
    const { servers } = JSON.parse(stdout) as { servers: Record<string, unknown>[] };
    expect(servers.map(({ name, transport, enabled }) => [name, transport, enabled])).toEqual([
      ["files", "stdio", true],
      ["local", "stdio", true],
      ["search", "http", true],
      ["events", "sse", false],
      ["either", "auto", true],
    ]);
    expect(stderr).toBe(
      `note: not understood in ${file}, left as it is and not started: "broken" (it has no command and no url)\n`,
    );
    const chat = pickChatConfig(settings()).mcpServers ?? [];
    expect(chat.map((server) => server.name)).toEqual(servers.map((server) => server.name));
    expect(chat[0]).toEqual({
      fromMap: true,
      name: "files",
      command: "npx",
      args: ["-y", "files-server"],
      env: { LEVEL: "3" },
    });
    expect(chat[1]).toMatchObject({
      command: "npx",
      args: ["local-server"],
      env: { MODE: "fast" },
    });
    expect(chat[2]).toMatchObject({ headers: { "X-Team": "a" } });
    expect(chat[4]).toMatchObject({ trusted: true, enabledTools: ["find"] });
  });

  it("keeps every entry when a server is added, changed, switched and removed", async () => {
    write({ model: "mine", mcpServers: MAP });
    expect((await mcp("add", "new", "npx", "new-server")).code).toBe(0);
    const added = { command: "npx", args: ["new-server"] };
    expect(settings()).toEqual({ model: "mine", mcpServers: { ...MAP, new: added } });

    expect((await mcp("disable", "files")).code).toBe(0);
    const files = { ...MAP.files, enabled: false };
    expect(settings().mcpServers).toEqual({ ...MAP, files, new: added });
    expect((await mcp("enable", "files")).code).toBe(0);
    expect(settings().mcpServers).toEqual({ ...MAP, new: added });

    expect((await mcp("enable", "events")).code).toBe(0);
    const events = { type: "sse", url: MAP.events.url, transport: "sse" };
    expect(settings().mcpServers).toEqual({ ...MAP, events, new: added });

    expect((await mcp("edit", "local", "--set", "trusted=true")).code).toBe(0);
    const local = { command: "npx", args: ["local-server"], env: { MODE: "fast" }, trusted: true };
    expect(settings().mcpServers).toEqual({ ...MAP, events, local, new: added });

    const removed = await mcp("remove", "new");
    expect([removed.code, removed.stdout]).toEqual([0, "Removed MCP server 'new' (user scope).\n"]);
    expect(settings().mcpServers).toEqual({ ...MAP, events, local });
    expect(removed.stderr).toContain('"broken" (it has no command and no url)');
  });

  it("holds back a tool that one of its servers changes, because no earlier version started it", async () => {
    write({ mcpServers: MAP });
    await mcp("add", "new", "npx", "new-server");
    expect(keepsChangedMcpTools("files", { OMEGA_HOME: home, HOME: home })).toBe(false);
  });

  it("is counted by omega doctor, with the entry it cannot read", () => {
    write({ mcpServers: MAP });
    const env = { OMEGA_HOME: home, HOME: home, PATH: "" };
    const { results } = collectDoctorChecks(env, home);
    expect(results.find(({ id }) => id === "mcp-config")?.measured).toContain("1 of 6 entries");
  });

  it("starts nothing from a project file, as before", async () => {
    mkdirSync(path.join(home, ".omega"));
    writeFileSync(
      path.join(home, ".omega", "chat.config.json"),
      JSON.stringify({ mcpServers: MAP }),
    );
    const { loadChatConfigWithDiagnostics } = await import("./chat/config.js");
    const env = { OMEGA_HOME: path.join(home, "own"), HOME: home };
    const { config, diagnostics } = loadChatConfigWithDiagnostics(home, env);
    expect(config.mcpServers).toBeUndefined();
    expect(diagnostics.map(({ message }) => message).join()).toContain("declared 5 MCP server(s)");
  });
});

describe("an entry Omega does not understand", () => {
  const LIST = [{ name: "good", command: "npx" }, { name: "typo", comand: "npx" }, "text", null];

  it.each([
    ["add", ["add", "new", "npx"], [...LIST, { name: "new", command: "npx" }]],
    [
      "disable",
      ["disable", "good"],
      [{ ...(LIST[0] as object), enabled: false }, ...LIST.slice(1)],
    ],
    [
      "edit",
      ["edit", "good", "--set", "command=node"],
      [{ name: "good", command: "node" }, ...LIST.slice(1)],
    ],
    ["remove", ["remove", "good"], LIST.slice(1)],
  ])("stays in the list on %s", async (_name, args, after) => {
    write({ mcpServers: LIST });
    const { code, stderr } = await mcp(...args);
    expect(code).toBe(0);
    expect(settings().mcpServers).toEqual(after);
    expect(stderr.split("\n")).toHaveLength(2);
    expect(stderr).toContain('"typo" (it has no command and no url), entry ');
  });

  it.each([{ mcpServers: LIST }, { mcpServers: { good: {}, typo: { comand: "npx" } } }])(
    "keeps its name: nothing is added, changed or removed under it",
    async (written) => {
      write(written);
      const before = readFileSync(file, "utf8");
      const added = await mcp("add", "typo", "npx");
      expect(added.code).toBe(1);
      expect(added.stdout).toContain(
        `nothing was written to ${file}: it already has "typo", and it has no command and no url`,
      );
      for (const [sub, ...rest] of [
        ["remove"],
        ["enable"],
        ["get"],
        ["edit", "--set", "command=npx"],
      ] as const) {
        const { code, stdout } = await mcp(sub, "typo", ...rest);
        expect(code).toBe(1);
        expect(stdout).toBe(
          `"typo" in ${file} is not understood: it has no command and no url. Correct it there, then run this again.\n`,
        );
      }
      const removed = await mcp("remove", "typo", "--json");
      expect(JSON.parse(removed.stdout)).toMatchObject({ removed: false });
      expect(removed.stderr).toContain('"typo"');
      expect(readFileSync(file, "utf8")).toBe(before);
      expect(configuredServerNames("user", { env: { OMEGA_HOME: home } })).toContain("typo");
    },
  );
});

describe("a file that cannot be kept whole", () => {
  it.each([
    [{ mcpServers: "npx server" }, '"mcpServers" is neither a list nor a map of servers'],
    [{ mcpServers: 7 }, '"mcpServers" is neither a list nor a map of servers'],
    [{ chat: [1] }, '"chat" is a list'],
  ])("is left alone", async (written, reason) => {
    write(written);
    const before = readFileSync(file, "utf8");
    const { code, stdout } = await mcp("add", "new", "npx");
    expect(code).toBe(1);
    expect(stdout).toBe(
      `omega mcp: nothing was written to ${file}: ${reason}. Correct that file, then run this again.\n`,
    );
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("gets its first server when the setting is empty", async () => {
    for (const written of [{ chat: null }, { mcpServers: null }, {}]) {
      write(written);
      expect((await mcp("add", "new", "npx")).code).toBe(0);
      expect(settings().mcpServers).toEqual([{ name: "new", command: "npx" }]);
    }
  });
});

it("keeps servers with names that JavaScript objects have themselves", () => {
  const written = JSON.parse(
    '{"__proto__":{"command":"a"},"constructor":{"command":"b"}}',
  ) as unknown;
  const servers = (writtenMcpServers(written) ?? []).flatMap(({ server }) => server ?? []);
  expect(servers.map(({ name }) => name)).toEqual(["__proto__", "constructor"]);
  const next = withMcpServers(written, [...servers, { name: "toString", command: "c" }]);
  expect(JSON.stringify(next)).toBe(
    '{"value":{"__proto__":{"command":"a"},"constructor":{"command":"b"},"toString":{"command":"c"}}}',
  );
});

describe("`disabled` in Omega's own list", () => {
  const entry = { name: "docs", command: "npx", args: ["docs"], note: "mine" };
  const servers = () => settings().mcpServers;

  it("keeps the server from starting, and `omega mcp enable` starts it again", async () => {
    write({
      mcpServers: [
        { ...entry, disabled: true },
        { ...entry, name: "both", enabled: true, disabled: true },
      ],
    });
    expect(pickChatConfig(settings()).mcpServers?.map(({ enabled }) => enabled)).toEqual([
      false,
      false,
    ]);
    const listed = await mcp("list", "--json");
    expect(listed.stderr).toBe("");
    expect(
      (JSON.parse(listed.stdout) as { servers: { enabled: boolean }[] }).servers.map(
        ({ enabled }) => enabled,
      ),
    ).toEqual([false, false]);
    expect((await mcp("enable", "docs")).code).toBe(0);
    expect(pickChatConfig(settings()).mcpServers?.[0]?.enabled).not.toBe(false);
    expect((servers() as object[])[0]).toEqual(entry);
    expect((servers() as object[])[1]).toEqual({
      ...entry,
      name: "both",
      enabled: true,
      disabled: true,
    });
  });

  it("is named when it is not true or false, and the server stays on", async () => {
    write({ mcpServers: [{ ...entry, disabled: "true" }] });
    const { stderr } = await mcp("list");
    expect(stderr).toContain('"docs" ("disabled" must be true or false)');
    expect(pickChatConfig(settings()).mcpServers?.[0]?.enabled).toBeUndefined();
  });

  it("names a server that a setting keeps from starting", async () => {
    write({
      mcpServers: [{ name: "docs", url: "https://docs.example/mcp", authHeader: "not a header" }],
    });
    const { code, stderr } = await mcp("list");
    expect(code).toBe(0);
    expect(stderr).toContain(
      `MCP server "docs" in ${file} is not started: its "authHeader" setting`,
    );
  });
});
