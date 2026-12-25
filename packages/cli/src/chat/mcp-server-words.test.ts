import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadChatMcpTools } from "./mcp-bridge.js";
import { formatMcpTestReport, probeMcpServer } from "./mcp-probe.js";
import { credentialsGiven, reasonLine } from "./mcp-server-words.js";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "omega-mcp-words-"));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const server = (script: string, env?: Record<string, string>, args: readonly string[] = []) => ({
  name: "db",
  command: process.execPath,
  args: ["-e", script, "--", ...args],
  ...(env !== undefined ? { env } : {}),
});

/** Invented keys, put together here so that no scanner takes them for real ones. */
const UUID_KEY = ["4f1c9a2e", "77b0", "4d1f", "9c3a", "5e8b6d204f17"].join("-");
const FIGMA_KEY = ["figd", "Tq9-xW2vLmZ84kRbNc", "7sYpHgJ3dFaUe6oKiMtQ5"].join("_");
const HEX = "9b1f4c7a2e6d8035".repeat(2);

async function noteOf(target: ReturnType<typeof server>): Promise<string> {
  const probe = await probeMcpServer(target, { env: { OMEGA_HOME: home } });
  return probe.connected ? "" : probe.note;
}

describe("a local server that stops at start", () => {
  it("is shown with its own reason in omega mcp test and at chat start", async () => {
    const target = server(
      `console.error("Starting db server\\nError: DATABASE_PATH is not set."); process.exit(1);`,
    );
    const probe = await probeMcpServer(target, { env: { OMEGA_HOME: home } });
    expect(probe.connected === false && probe.note).toMatch(
      /exited with code 1.*\n {4}server said: Error: DATABASE_PATH is not set\.$/,
    );
    const report = formatMcpTestReport(target, probe, "user", { OMEGA_HOME: home });
    expect(report.split("\n")).toContain("    server said: Error: DATABASE_PATH is not set.");
    expect(report).not.toContain("u000a");
    const chat = await loadChatMcpTools([target], { env: { OMEGA_HOME: home } });
    expect(chat.notes[0]).toContain("server said: Error: DATABASE_PATH is not set.");
  });

  it("is shown with a reason it printed to its output, masked", async () => {
    const value = ["given", "plain", "value"].join("-");
    const target = server(
      `console.log("db server 1.2\\nError: login refused for " + process.env.DB_LOGIN); process.exitCode = 1;`,
      { DB_LOGIN: value },
    );
    const note = await noteOf(target);
    expect(note).toMatch(
      /exited with code 1.*\n {4}server said: Error: login refused for \[redacted\]$/i,
    );
    expect(note).not.toContain(value);
  });

  it("connects although it prints text to its output", async () => {
    const script = `console.log("db server 1.2 ready");
      require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
        const { id, method } = JSON.parse(line);
        console.log("got " + method);
        const result = method === "initialize"
          ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "db", version: "1" } }
          : { tools: [{ name: "query", inputSchema: { type: "object" } }] };
        if (id !== undefined) console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
      });`;
    const probe = await probeMcpServer(server(script), { env: { OMEGA_HOME: home } });
    expect(probe).toMatchObject({ connected: true });
  });

  it("never prints a value Omega gave the server, or a terminal code", async () => {
    const value = ["given", "plain", "value"].join("-");
    const target = server(
      `console.error("\\u001b[31mError: login refused for " + process.env.DB_LOGIN); process.exit(1);`,
      { DB_LOGIN: value },
    );
    const probe = await probeMcpServer(target, { env: { OMEGA_HOME: home } });
    const note = probe.connected ? "" : probe.note;
    expect(note).toContain("server said: Error: login refused for [redacted]");
    expect(note).not.toContain(value);
    expect(note).not.toContain("\u001b");
  });

  it("never prints the rest of a value whose start was cut off", async () => {
    const value = ["zq7TmPa31Lkw", "X9vRbN42"].join("");
    const long = `process.stderr.write("cfg=" + process.env.DB_LOGIN + " is invalid " + "y".repeat(8165) + "\\n");`;
    const note = await noteOf(server(`${long} process.exitCode = 1;`, { DB_LOGIN: value }));
    expect(note).toContain("exited with code 1");
    expect(note).not.toContain(value.slice(-8));
    const after = await noteOf(
      server(`${long} console.error("Error: no database"); process.exitCode = 1;`, {
        DB_LOGIN: value,
      }),
    );
    expect(after).toContain("server said: Error: no database");
  });

  it("masks each line of a value that has several", async () => {
    const lines = ["-----BEGIN THING-----", "q8ZtW3nL5vXc", "-----END THING-----"];
    const target = server(
      `console.error("cannot read " + process.env.DB_CERT.split("\\n")[1]); process.exit(1);`,
      { DB_CERT: lines.join("\n") },
    );
    expect(await noteOf(target)).toContain("server said: cannot read [redacted]");
  });

  it("masks a key given as an argument and keeps a file name", async () => {
    const script = `console.error("Error: /srv/Tools2/McpServer1.js: Invalid API key: " + process.argv.at(-1).replace(/^--[a-z-]+=/, "")); process.exit(1);`;
    for (const args of [[`--figma-api-key=${FIGMA_KEY}`], ["--api-key", UUID_KEY]]) {
      const target = server(script, undefined, ["/srv/Tools2/McpServer1.js", ...args]);
      const said = "server said: Error: /srv/Tools2/McpServer1.js: Invalid API key: [redacted]";
      expect(await noteOf(target)).toContain(said);
      const chat = await loadChatMcpTools([target], { env: { OMEGA_HOME: home } });
      expect(chat.notes[0]).toContain(said);
    }
  });

  it("says nothing more when the server wrote nothing", async () => {
    const probe = await probeMcpServer(server("process.exit(1);"), { env: { OMEGA_HOME: home } });
    expect(probe.connected === false && probe.note).not.toContain("server said");
  });
});

describe("credentialsGiven", () => {
  it.each([
    ["a figma key", [`--figma-api-key=${FIGMA_KEY}`], FIGMA_KEY],
    ["a UUID", ["run", UUID_KEY], UUID_KEY],
    ["a prefix and hex", [`sntryu_${HEX}`], `sntryu_${HEX}`],
    ["a short prefix and hex", [`fc-${HEX}`], `fc-${HEX}`],
    ["a plain password", ["--password", "correct horse"], "correct horse"],
    ["a password of digits", ["--db-pass=48151623"], "48151623"],
    ["a docker setting", ["run", "-e", "SOME_TOKEN=opaque", "mcp/x"], "opaque"],
    ["a header", ["--header", "Authorization: Bearer opaque"], "opaque"],
    ["a header without a space", ["--header", "X-Api-Key:opaque"], "opaque"],
    ["an address with a password", ["postgres://me:p%40ssw@localhost/db"], "p@ssw"],
    ["an address with a key", ["https://x.test/mcp?api_key=opaque&v=1"], "opaque"],
    ["an address with a key in its path", [`https://x.test/s/${HEX}/mcp`], HEX],
    ["a shell line", ["-c", "npx server --token opaque"], "opaque"],
    ["JSON in a setting", ['{"Authorization":"Bearer opaque","V":"2022-06-28"}'], "opaque"],
  ])("finds %s", (_name, args, credential) => {
    expect(credentialsGiven(args)).toContain(credential);
  });

  it.each([
    [["-y", "@modelcontextprotocol/server-filesystem@2025.11.3", "/Users/alice/Projects2/App1"]],
    [["-y", "@acme/My-Mcp-Server-Project2", "--port", "8931", "--max-tokens", "4000"]],
    [[`/var/folders/${HEX}/server.js`, `../${HEX}/run`]],
    [["C:\\Users\\alice\\Tools2\\McpServer1Build.js", "src/Servers/McpServer2Build.js"]],
    [["run", "-i", "--rm", "-e", "GITHUB_TOKEN", "ghcr.io/github/github-mcp-server:v0.24"]],
    [
      [
        "--directory",
        "/srv/x",
        "run",
        "server.py",
        "--api-key-env",
        "MY_KEY",
        "--browser",
        "msedge",
      ],
    ],
    [
      [
        "postgresql://localhost:5432/test",
        "https://mcp.context7.com/mcp",
        "--token-file",
        "/etc/t",
      ],
    ],
  ])("keeps %j readable", (args) => {
    expect(credentialsGiven(args)).toEqual([]);
  });
});

describe("reasonLine", () => {
  it.each([
    [
      "a Node stack",
      "node:internal/modules/cjs/loader:1228\n  throw err;\n  ^\n\nError: Cannot find module '/x.js'\n    at Module._resolve (node:internal)\n}\n\nNode.js v22.18.0\n",
      "Error: Cannot find module '/x.js'",
    ],
    [
      "a Python traceback",
      "Traceback (most recent call last):\n  File \"s.py\", line 1, in <module>\nModuleNotFoundError: No module named 'mcp'\n",
      "ModuleNotFoundError: No module named 'mcp'",
    ],
    [
      "npm",
      "npm warn deprecated x@1.0.0: not required any more\nnpm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/none\nnpm error A complete log of this run can be found in: /x\n",
      "npm error 404 Not Found - GET https://registry.npmjs.org/none",
    ],
    ["plain text", "bye\r\n", "bye"],
  ])("finds the reason in %s", (_name, text, line) => {
    expect(reasonLine(text)).toBe(line);
  });
});
