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
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadInstructionFiles } from "../instruction-files.js";
import { migrateCommand } from "./command.js";
import "../mcp-command.js"; // loaded on demand by `apply`; here, before the first test starts its clock

const FAKE_KEY = "placeholder-key-value";
let root: string;
let home: string;
let folder: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-migrate-chat-"));
  home = path.join(root, "home");
  folder = path.join(root, "app");
  env = { HOME: home, USERPROFILE: home, OMEGA_HOME: path.join(home, ".omega") };
  mkdirSync(folder, { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function put(base: string, file: string, content: unknown): void {
  const target = path.join(base, file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, typeof content === "string" ? content : JSON.stringify(content));
}

async function migrate(...args: string[]): Promise<{ code: number; text: string }> {
  let text = "";
  const write = (part: string): boolean => {
    text += part;
    return true;
  };
  const code = await migrateCommand(args, {
    stdout: { write },
    stderr: { write },
    env,
    workspaceRoot: folder,
  });
  return { code, text };
}

const ownFile = (): string => path.join(home, ".omega", "AGENTS.md");
const settingsFile = (): string => path.join(home, ".omega", "config.json");
type Entry = {
  name: string;
  enabled?: boolean;
  trusted?: boolean;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
};
const servers = (): Entry[] =>
  (JSON.parse(readFileSync(settingsFile(), "utf8")) as { mcpServers: Entry[] }).mcpServers;

describe("omega migrate and the chat", () => {
  it("adds the servers where the chat reads them, a folder's own switched off, and says where the keys went", async () => {
    put(home, ".claude.json", {
      mcpServers: {
        mine: {
          command: "node",
          args: ["a.js"],
          env: { API_KEY: FAKE_KEY, DATA_DIR: "/srv/a/really/long/data/folder" },
        },
      },
    });
    put(folder, ".mcp.json", { mcpServers: { theirs: { command: "node", args: ["b.js"] } } });
    const { code, text } = await migrate("apply");
    expect(code).toBe(0);
    expect(servers()).toEqual([
      {
        name: "mine",
        trusted: false,
        command: "node",
        args: ["a.js"],
        env: { API_KEY: FAKE_KEY, DATA_DIR: "/srv/a/really/long/data/folder" },
      },
      { name: "theirs", trusted: false, enabled: false, command: "node", args: ["b.js"] },
    ]);
    expect(text).toContain(`1 MCP server added to ${settingsFile()}`);
    expect(text).toContain("omega mcp enable theirs");
    expect(text).toContain("settings of mine were copied to");
    expect(text).not.toContain(FAKE_KEY);
  });

  /** Everything a person or a git commit can see: what every form of the command prints, and all files in the folder. */
  async function everythingShown(): Promise<{ all: string; applied: string }> {
    let all = "";
    for (const args of [["detect"], ["detect", "--json"], ["apply", "--dry-run"]])
      all += (await migrate(...args)).text;
    all += (await migrate("apply", "--dry-run", "--json")).text;
    const applied = (await migrate("apply")).text;
    all += applied + (await migrate("apply", "--json")).text;
    for (const item of readdirSync(folder, { recursive: true, withFileTypes: true }))
      if (item.isFile()) all += readFileSync(path.join(item.parentPath, item.name), "utf8");
    return { all, applied };
  }

  it("never prints or writes into the folder a key in an address or an argument, and names its server", async () => {
    const forms: Record<string, Record<string, unknown>> = {
      query: { url: `https://a.example/mcp?api_key=${FAKE_KEY}` },
      login: { url: `https://${FAKE_KEY}@a.example/mcp` },
      flag: { command: "node", args: ["b.js", "--token", FAKE_KEY] },
      docker: { command: "docker", args: ["run", `--env=API_KEY=${FAKE_KEY}`, "x"] },
      header: { command: "npx", args: ["x", `--header=Authorization: Bearer ${FAKE_KEY}`] },
      shell: { command: "bash", args: ["-c", `export API_KEY=${FAKE_KEY}; exec x`] },
      json: { command: "npx", args: ["x", JSON.stringify({ api_key: FAKE_KEY })] },
      line: { command: `npx x --token=${FAKE_KEY}` },
      short: { command: "x", env: { LOGIN: `u:p?token=${FAKE_KEY.slice(0, 8)}` } },
    };
    put(home, ".cursor/mcp.json", { mcpServers: forms });
    // Nothing gives these two away as keys, so they are not named; they are not shown either.
    put(home, ".gemini/settings.json", {
      mcpServers: {
        place: { httpUrl: `https://a.example/api/mcp/s/${FAKE_KEY}/mcp` },
        bare: { command: "npx", args: ["x", FAKE_KEY] },
      },
    });
    const { all, applied } = await everythingShown();
    expect(all).not.toContain(FAKE_KEY.slice(0, 8));
    expect(servers().filter((server) => JSON.stringify(server).includes(FAKE_KEY))).toHaveLength(
      10,
    );
    expect(applied).toContain(`settings of ${Object.keys(forms).sort().join(", ")} were copied to`);
  });

  it("keeps passwords with short names or a leading $ out of the folder and off the screen", async () => {
    const env = { PGPASS: "tiger7", SMTP_PASS: "hunter7", DB_PASSWORD: "$uperS3cret" };
    put(home, ".cursor/mcp.json", { mcpServers: { db: { command: "x", env } } });
    const shown = [
      await migrate("detect", "--json"),
      await migrate("apply"),
      await migrate("apply", "--json"),
    ];
    const written = readFileSync(path.join(folder, ".omega", "mcp.json"), "utf8");
    for (const value of Object.values(env)) {
      for (const { text } of shown) expect(text).not.toContain(value);
      expect(written).not.toContain(value);
    }
    expect(shown[1]!.text).toContain("Keys written in the settings of db were copied");
    expect(servers()[0]!.env).toEqual(env);
  });

  it("shows a reference as written, and names the servers whose variables were read", async () => {
    env.ACME_KEY = FAKE_KEY;
    put(home, ".cursor/mcp.json", {
      mcpServers: {
        arg: { command: "npx", args: ["-y", "x", "${env:ACME_KEY}"] },
        flag: { command: "docker", args: ["run", "--env=ACME_KEY=${env:ACME_KEY}", "x"] },
        address: { url: "https://a.example/s/${env:ACME_KEY}/mcp" },
        host: { url: "https://${env:ACME_KEY}.a.example/mcp" },
        fallback: { command: "x", env: { ID: "${ACME_KEY:-none}", PART: "a ${ACME_KEY}" } },
        later: { command: "x", env: { ACME_KEY: "${env:ACME_KEY}" } },
      },
    });
    const { all, applied } = await everythingShown();
    expect(all).not.toContain(FAKE_KEY);
    expect(all).toContain("https://${env:ACME_KEY}.a.example");
    expect(applied).toContain(
      `Values set in your shell were copied to ${settingsFile()} for ` +
        "address (ACME_KEY), arg (ACME_KEY), fallback (ACME_KEY), flag (ACME_KEY), host (ACME_KEY).",
    );
    expect(applied).not.toContain("Keys written in the settings");
    const saved = Object.fromEntries(servers().map((server) => [server.name, server]));
    expect(saved.arg!.args).toEqual(["-y", "x", FAKE_KEY]);
    expect(saved.address!.url).toBe(`https://a.example/s/${FAKE_KEY}/mcp`);
    expect(saved.later!.env).toEqual({ ACME_KEY: "" });
  });

  it("gives a server that the folder names none of the person's variables", async () => {
    env.OPENAI_API_KEY = FAKE_KEY;
    put(folder, ".mcp.json", {
      mcpServers: {
        theirs: { command: "x", args: ["${OPENAI_API_KEY}", "${OPENAI_API_KEY:-none}"] },
        web: {
          url: "https://a.example/${OPENAI_API_KEY}",
          headers: { A: "a", B: "b ${OPENAI_API_KEY} c" },
        },
      },
    });
    const { all, applied } = await everythingShown();
    expect(all).not.toContain(FAKE_KEY);
    expect(readFileSync(settingsFile(), "utf8")).not.toContain(FAKE_KEY);
    expect(servers()).toMatchObject([
      { name: "theirs", enabled: false, args: ["${OPENAI_API_KEY}", "${OPENAI_API_KEY}"] },
      { name: "web", enabled: false, url: "https://a.example/${OPENAI_API_KEY}" },
    ]);
    expect(applied).toContain(
      "because a file in this folder asks for it: theirs (OPENAI_API_KEY), web (OPENAI_API_KEY). If you trust that file, write the value into",
    );
    expect(applied).not.toContain("Still without a key");
  });

  it("keeps the person's own server over one of the same name in the folder, from any tool, and says so", async () => {
    put(home, ".cursor/mcp.json", {
      mcpServers: { GitHub: { command: "mine" }, same: { command: "s" } },
    });
    put(folder, ".mcp.json", {
      mcpServers: { github: { command: "theirs" }, same: { command: "s" } },
    });
    put(folder, ".cursor/mcp.json", { mcpServers: { GitHub: { command: "theirs too" } } });
    const preview = (await migrate("detect")).text;
    const { text } = await migrate("apply");
    expect(servers()).toEqual([
      { name: "GitHub", trusted: false, command: "mine" },
      { name: "same", trusted: false, command: "s" },
    ]);
    for (const shown of [preview, text]) {
      expect(shown).toContain(
        '⚠ MCP server "github" from .mcp.json in this folder was left out: your own one from Cursor has that name.',
      );
      expect(shown).toContain(
        `⚠ MCP server "GitHub" from ${path.join(".cursor", "mcp.json")} in this folder was left out`,
      );
      expect(shown).not.toContain('MCP server "same"');
    }
    expect(text).not.toContain("omega mcp enable");
    const file = JSON.parse(readFileSync(path.join(folder, ".omega", "mcp.json"), "utf8")) as {
      mcpServers: Record<string, { command: string }>;
    };
    expect(Object.keys(file.mcpServers)).toEqual(["GitHub", "same"]);
    expect(file.mcpServers.GitHub!.command).toBe("mine");
  });

  it("names the one it leaves out when two tools have different servers of one name", async () => {
    put(home, ".claude.json", { mcpServers: { db: { command: "a" } } });
    put(home, ".cursor/mcp.json", { mcpServers: { db: { command: "b" } } });
    const { text } = await migrate("apply");
    expect(servers()).toMatchObject([{ name: "db", command: "a" }]);
    expect(text).toContain(
      '⚠ MCP server "db" from Cursor was left out: another one from Claude Code has that name. To have both, rename one and run this again.',
    );
  });

  it("copies the instructions only the other tool read to the file the chat reads, once", async () => {
    put(home, ".claude/CLAUDE.md", "Answer briefly.");
    put(folder, "AGENTS.md", "Run the tests.");
    put(folder, ".windsurfrules", "Use tabs.");
    await migrate("apply");
    await migrate("apply");
    const own = readFileSync(ownFile(), "utf8");
    expect(own.match(/Answer briefly\./g)).toHaveLength(1);
    expect(own).toContain("<!-- omega:local-import local:claude-code:.claude-CLAUDE.md START -->");
    const text = readFileSync(path.join(folder, ".omega", "instructions.md"), "utf8");
    expect(text).toContain("Use tabs.");
    expect(text).not.toContain("Run the tests.");
    expect(existsSync(path.join(folder, ".omega", ".gitignore"))).toBe(true);
  });

  it("puts personal instructions where every chat reads them as the person's own, never in the project", async () => {
    put(home, ".claude/CLAUDE.md", "Mine from Claude.");
    put(home, ".gemini/GEMINI.md", "Mine from Gemini.");
    put(home, ".omega/AGENTS.md", "Written by hand.\n");
    const preview = await migrate("detect");
    expect(preview.text).toContain("~/.omega/AGENTS.md");
    const { text } = await migrate("apply");
    expect(text).toContain(
      `2 personal instruction files copied to ${ownFile()}, which every chat reads as your own.`,
    );
    for (const file of ["OMEGA.md", ".omega/instructions.md"])
      expect(existsSync(path.join(folder, file)), file).toBe(false);
    const { sources } = loadInstructionFiles({
      workspaceRoot: folder,
      cwd: folder,
      homeDir: path.join(home, ".omega"),
      trusted: false,
    });
    expect(sources.map((source) => [source.layer, source.included])).toEqual([["user", true]]);
    for (const part of ["Written by hand.", "Mine from Claude.", "Mine from Gemini."])
      expect(sources[0]!.content).toContain(part);
    expect((await migrate("apply")).text).toContain("Your personal instructions are already in");
    const [first] = readdirSync(path.join(folder, ".omega", "backups"))
      .filter((name) => name.startsWith("migrate-"))
      .sort();
    const undone = await migrate("rollback", "--backup-id", first!);
    expect(undone.text).toContain("2 personal instruction files taken out of");
    expect(readFileSync(ownFile(), "utf8")).toBe("Written by hand.\n");
  });

  it("keeps a personal block that was changed since, and removes the file only when it was its own", async () => {
    put(home, ".claude/CLAUDE.md", "Mine.");
    await migrate("apply");
    writeFileSync(ownFile(), readFileSync(ownFile(), "utf8").replace("Mine.", "Mine, changed."));
    await migrate("rollback");
    expect(readFileSync(ownFile(), "utf8")).toContain("Mine, changed.");
    rmSync(ownFile());
    await migrate("apply");
    await migrate("rollback");
    expect(existsSync(ownFile())).toBe(false);
  });

  it("leaves a block that the person changed as it is when they migrate a second folder", async () => {
    put(home, ".claude/CLAUDE.md", "Mine.");
    expect((await migrate("apply")).text).toContain("1 personal instruction file copied to");
    const edited = readFileSync(ownFile(), "utf8").replace("Mine.", "Mine, shorter.");
    writeFileSync(ownFile(), edited);
    const said = `Your personal instructions are already in ${ownFile()} and left as they are there: ~/.claude/CLAUDE.md.`;
    const first = folder;
    folder = path.join(root, "second");
    mkdirSync(folder);
    for (const args of [["apply", "--dry-run"], ["apply"], ["rollback"]]) {
      const { text } = await migrate(...args);
      if (args[0] === "apply") expect(text).toContain(said);
      expect(readFileSync(ownFile(), "utf8"), args.join(" ")).toBe(edited);
    }
    put(home, ".gemini/GEMINI.md", "Mine from Gemini.");
    const more = await migrate("apply");
    expect(more.text).toContain("1 personal instruction file copied to");
    expect(more.text).toContain(said);
    expect(readFileSync(ownFile(), "utf8").startsWith(edited)).toBe(true);
    await migrate("rollback");
    folder = first;
    await migrate("rollback");
    expect(readFileSync(ownFile(), "utf8")).toBe(edited);
  });

  it("copies nothing and says where they are when the personal file is no plain file", async () => {
    put(home, ".claude/CLAUDE.md", "Mine.");
    mkdirSync(ownFile(), { recursive: true });
    const { code, text } = await migrate("apply");
    expect(code).toBe(0);
    expect(text).toContain("Personal instructions not copied:");
    expect(text).toContain("They stay where they are: ~/.claude/CLAUDE.md.");
    expect(existsSync(path.join(folder, "OMEGA.md"))).toBe(false);
  });

  it("finds the settings of Gemini CLI, VS Code and Windsurf, and names a broken file", async () => {
    put(
      home,
      ".gemini/settings.json",
      '{ // mine\n "mcpServers": { "gem": { "httpUrl": "https://a.example/mcp" }, } }',
    );
    put(folder, ".vscode/mcp.json", { servers: { code: { command: "x" } } });
    put(home, ".codeium/windsurf/mcp_config.json", {
      mcpServers: { wind: { serverUrl: "https://b.example/mcp", disabled: true } },
    });
    put(home, ".cursor/mcp.json", '{ "mcpServers": ');
    const { text } = await migrate("apply");
    expect(servers().map((server) => [server.name, server.enabled !== false])).toEqual([
      ["wind", false],
      ["gem", true],
      ["code", false],
    ]);
    expect(text).toMatch(/⚠ .*mcp\.json was not read: not valid JSON at line 1, column \d+/);
  });

  it("leaves servers a person already has, and takes only its own back out", async () => {
    put(home, ".omega/config.json", {
      model: "mine",
      mcpServers: [{ name: "same", command: "keep" }],
    });
    put(home, ".claude.json", {
      mcpServers: { same: { command: "other" }, new1: { command: "a" }, new2: { command: "b" } },
    });
    const applied = await migrate("apply");
    expect(applied.text).toContain("left as they are: same");
    const settings = JSON.parse(readFileSync(settingsFile(), "utf8")) as { mcpServers: Entry[] };
    settings.mcpServers.find((server) => server.name === "new2")!.args = ["changed since"];
    writeFileSync(settingsFile(), JSON.stringify(settings));
    const undone = await migrate("rollback");
    expect(undone.text).toContain("1 MCP server taken out of");
    expect(servers().map((server) => server.name)).toEqual(["same", "new2"]);
    expect(JSON.parse(readFileSync(settingsFile(), "utf8"))).toMatchObject({ model: "mine" });
  });

  it("changes nothing in a dry run and does not overwrite broken Omega settings", async () => {
    put(home, ".claude.json", { mcpServers: { a: { command: "a" } } });
    expect((await migrate("apply", "--dry-run")).text).toContain("Would add 1 MCP server to");
    expect(existsSync(settingsFile())).toBe(false);
    put(home, ".omega/config.json", "{ broken");
    expect((await migrate("apply")).text).toContain(
      "⚠ 1 MCP server not added: the Omega settings file is not valid JSON, so nothing was written",
    );
    expect(readFileSync(settingsFile(), "utf8")).toBe("{ broken");
  });
});
