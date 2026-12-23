import { describe, expect, it } from "vitest";
import { importedServerNotes, mcpSettingsEntry, normalizeMcpServer } from "./mcp-normalize.js";
import { parseTomlLite } from "./toml-lite.js";

const HOME = "/home/someone";
const gemini = (raw: unknown, env: Record<string, string> = {}, fromFolder = false) =>
  normalizeMcpServer("s", raw, {
    env,
    home: HOME,
    shortReferences: true,
    ...(fromFolder ? { fromFolder } : {}),
  })!;

describe("Gemini CLI's $NAME", () => {
  const remote = (value: string) => ({
    httpUrl: "https://a.example/mcp",
    headers: { "X-Team": "$TEAM", Authorization: value },
  });

  it.each(["Bearer $MY_TOKEN", "Bearer ${MY_TOKEN}"])(
    "reads %s from the environment when the server starts and never saves the value",
    (value) => {
      for (const env of [{ MY_TOKEN: "value-in-the-shell" }, {}] as Record<string, string>[]) {
        const entry = mcpSettingsEntry(gemini(remote(value), env));
        expect(entry.authTokenEnv).toBe("MY_TOKEN");
        expect(entry.authHeader).toBeUndefined();
        expect(JSON.stringify(entry)).not.toContain("value-in-the-shell");
      }
    },
  );

  it("says in words which name is not set", () => {
    const [note] = importedServerNotes(
      [gemini(remote("Bearer $MY_TOKEN"), { TEAM: "7" })].map((server) => ({ ...server })),
      "/x/config.json",
      "linux",
    ).filter((line) => line.startsWith("Still"));
    expect(note).toBe(
      "Still without a key: s (MY_TOKEN). Type /mcp key MY_TOKEN in the chat, or set it in your shell.",
    );
  });

  it("knows a name that is not set also when it is the whole value", () => {
    const remoteServer = gemini({
      httpUrl: "https://a.example/mcp",
      headers: { "X-Api-Key": "$MY_TOKEN" },
    });
    expect(remoteServer).toMatchObject({
      authTokenEnv: "MY_TOKEN",
      authHeader: "X-Api-Key",
      needs: ["MY_TOKEN"],
    });
    expect(remoteServer.headers).toBeUndefined();
    expect(
      gemini({
        command: "x",
        env: { A: "$MY_TOKEN", MY_TOKEN: "$MY_TOKEN", B: "a$MY_TOKEN", C: "$$MY_TOKEN" },
      }),
    ).toMatchObject({
      env: { A: "${MY_TOKEN}", MY_TOKEN: "", B: "a$MY_TOKEN", C: "$$MY_TOKEN" },
      needs: ["MY_TOKEN"],
    });
  });

  it("fills a name inside a longer text, and leaves text that is no reference alone", () => {
    const server = gemini(
      {
        command: "x",
        args: ["--root", "$DOCS/a", "cost$", "pa$sword", "$$DOCS"],
        env: { A: "$MY_TOKEN", DB_PASSWORD: "$uperS3cret", B: "%MY_TOKEN%" },
      },
      { DOCS: "/docs", MY_TOKEN: "t" },
    );
    expect(server.args).toEqual(["--root", "/docs/a", "cost$", "pa$sword", "$/docs"]);
    expect(server.env).toEqual({ A: "${MY_TOKEN}", DB_PASSWORD: "$uperS3cret", B: "${MY_TOKEN}" });
  });

  it("puts no value into a server that the folder names", () => {
    const server = gemini(
      { command: "x", args: ["--key=$MY_TOKEN"] },
      { MY_TOKEN: "value-in-the-shell" },
      true,
    );
    expect(server).toMatchObject({ args: ["--key=${MY_TOKEN}"], unfilled: ["MY_TOKEN"] });
  });

  it("is plain text in every other tool", () => {
    const server = normalizeMcpServer(
      "s",
      { command: "x", args: ["$MY_TOKEN"], env: { A: "$MY_TOKEN" } },
      { env: { MY_TOKEN: "t" }, home: HOME },
    )!;
    expect(server).toMatchObject({ args: ["$MY_TOKEN"], env: { A: "$MY_TOKEN" } });
  });
});

describe("Codex's env_vars", () => {
  const table = parseTomlLite(`[mcp_servers.s]
command = "x"
env_vars = ["MY_TOKEN", "TWO", { name = "THREE", source = "local" }, { name = "FAR", source = "remote" }]
[mcp_servers.s.env]
TWO = "2"
`) as { mcp_servers: { s: unknown } };

  it("keeps the names, so that the server gets the values when it starts", () => {
    const server = normalizeMcpServer("s", table.mcp_servers.s, {
      env: { THREE: "3" },
      home: HOME,
    })!;
    expect(mcpSettingsEntry(server).env).toEqual({ MY_TOKEN: "", TWO: "2", THREE: "" });
    expect(server.needs).toEqual(["MY_TOKEN"]);
  });
});
