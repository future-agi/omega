import { describe, expect, it } from "vitest";
import { parseMcpAddArgs } from "./mcp-add.js";
import { resolveTuiSlash } from "./tui/slash.js";

/** What the chat makes of a line as a person types it. */
function typed(line: string) {
  const action = resolveTuiSlash(line);
  if (action?.kind !== "mcpAdd") throw new Error("not an /mcp add line");
  return parseMcpAddArgs(action.argv);
}

describe("parseMcpAddArgs", () => {
  it("parses a stdio server (name + command + args)", () => {
    const r = parseMcpAddArgs(["playwright", "npx", "-y", "@playwright/mcp@latest"]);
    expect(r).toEqual({
      ok: true,
      entry: { name: "playwright", command: "npx", trusted: false, args: ["-y", "@playwright/mcp@latest"] }
    });
  });

  it("collects repeated --env into an env map and keeps it off the args", () => {
    const r = parseMcpAddArgs(["gh", "npx", "server", "--env", "TOKEN=abc", "--env", "ORG=omega"]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.entry).toMatchObject({ name: "gh", command: "npx", args: ["server"], env: { TOKEN: "abc", ORG: "omega" }, trusted: false });
  });

  it("keeps a local server's working directory in the entry", () => {
    const r = parseMcpAddArgs(["gh", "npx", "server", "--cwd", "/workspace/project"]);
    expect(r).toEqual({
      ok: true,
      entry: { name: "gh", command: "npx", args: ["server"], cwd: "/workspace/project", trusted: false }
    });
    expect(parseMcpAddArgs(["remote", "--url", "https://mcp.example", "--cwd", "/workspace"])).toMatchObject({ ok: false });
  });

  it("parses an http server via --url with headers + token-env", () => {
    const r = parseMcpAddArgs(["remote", "--url", "https://mcp.example.com/sse", "--header", "X-Org=omega", "--token-env", "REMOTE_TOKEN"]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.entry).toEqual({
      name: "remote",
      url: "https://mcp.example.com/sse",
      trusted: false, transport: "auto",
      authTokenEnv: "REMOTE_TOKEN",
      headers: { "X-Org": "omega" }
    });
  });

  it("ALWAYS sets trusted:false (an in-chat server is gated by default)", () => {
    const stdio = parseMcpAddArgs(["a", "cmd"]);
    const http = parseMcpAddArgs(["b", "--url", "http://x"]);
    expect(stdio.ok && stdio.entry.trusted).toBe(false);
    expect(http.ok && http.entry.trusted).toBe(false);
  });

  it("preserves '=' inside an env value (only splits on the first '=')", () => {
    const r = parseMcpAddArgs(["s", "cmd", "--env", "DSN=postgres://u:p@h/db?x=1"]);
    expect(r.ok && r.entry.env).toEqual({ DSN: "postgres://u:p@h/db?x=1" });
  });

  it("rejects a missing name", () => {
    expect(parseMcpAddArgs([])).toMatchObject({ ok: false });
    expect(parseMcpAddArgs(["--env", "A=1"])).toMatchObject({ ok: false });
  });

  it("rejects a stdio server with no command", () => {
    expect(parseMcpAddArgs(["lonely"])).toMatchObject({ ok: false });
  });

  it("rejects --url combined with a command (ambiguous transport)", () => {
    expect(parseMcpAddArgs(["x", "cmd", "--url", "http://y"])).toMatchObject({ ok: false });
  });

  it("rejects --header / --token-env on a stdio server", () => {
    expect(parseMcpAddArgs(["x", "cmd", "--header", "A=b"])).toMatchObject({ ok: false });
    expect(parseMcpAddArgs(["x", "cmd", "--token-env", "T"])).toMatchObject({ ok: false });
  });

  it("rejects malformed --env (no '=')", () => {
    expect(parseMcpAddArgs(["x", "cmd", "--env", "JUSTKEY"])).toMatchObject({ ok: false });
  });

  it("rejects an unknown flag", () => {
    expect(parseMcpAddArgs(["x", "cmd", "--wat"])).toMatchObject({ ok: false });
  });

  it("passes everything after a literal -- through as positional server args (QA #6)", () => {
    expect(parseMcpAddArgs(["x", "node", "server.js", "--env", "A=b", "--", "--port", "8080"])).toEqual({
      ok: true,
      entry: {
        name: "x",
        command: "node",
        trusted: false,
        args: ["server.js", "--port", "8080"],
        env: { A: "b" }
      }
    });
  });

  it("takes a bare address as the server, and a header written with a colon", () => {
    expect(parseMcpAddArgs(["docs", "https://h.example/mcp", "--header", "X-Key: a=b"])).toEqual({
      ok: true, entry: { name: "docs", url: "https://h.example/mcp", trusted: false, headers: { "X-Key": "a=b" } }
    });
    expect(parseMcpAddArgs(["old", "https://h.example/sse"])).toMatchObject({ ok: true, entry: { transport: "auto" } });
    expect(parseMcpAddArgs(["x", "https://h.example/mcp", "more"])).toMatchObject({ ok: true, entry: { command: "https://h.example/mcp" } });
    const nameless = parseMcpAddArgs(["docs", "https://h.example/mcp", "--header", "key-12345678"]);
    expect(nameless).toMatchObject({ ok: false });
    expect(JSON.stringify(nameless)).not.toContain("key-12345678");
  });

  it.each([
    ['--url https://h.example/mcp --header "Authorization: Bearer tok-1"', { Authorization: "Bearer tok-1" }],
    ['https://h.example/mcp --header "X-API-Key: k-1"', { "X-API-Key": "k-1" }],
    ["--url 'https://h.example/mcp' --header 'X-API-Key: k-1' --header X-Org=omega", { "X-API-Key": "k-1", "X-Org": "omega" }],
    ['--header "X-Org=omega" --url "https://h.example/mcp"', { "X-Org": "omega" }],
    ['--url https://h.example/mcp --header X-Tag="omega"', { "X-Tag": '"omega"' }]
  ])("reads a quoted value from the typed line: %s", (line, headers) => {
    expect(typed(`/mcp add docs ${line}`)).toEqual({ ok: true, entry: { name: "docs", url: "https://h.example/mcp", trusted: false, headers } });
  });

  it("leaves the quotes of a local command alone", () => {
    expect(typed('/mcp add x npx pkg {"a":1} "b c" --env A="b" -- --header "X: y"')).toEqual({
      ok: true,
      entry: { name: "x", command: "npx", trusted: false, args: ["pkg", '{"a":1}', '"b', 'c"', "--header", '"X:', 'y"'], env: { A: '"b"' } }
    });
  });

  it("names the quotes when a header with a blank has none, and never shows its value", () => {
    for (const header of ['"Authorization: Bearer tok-1', '"', "Authorization: Bearer tok-1"]) {
      const refused = typed(`/mcp add docs --url https://h.example/mcp --header ${header}`);
      expect(refused).toMatchObject({ ok: false, error: expect.stringContaining('--header "Name: value"') });
      expect(JSON.stringify(refused)).not.toContain("tok-1");
    }
  });
});
