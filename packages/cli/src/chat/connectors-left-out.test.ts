/**
 * The OSS registry lists only servers OSS can sign in to. Bundle 2026.11.16.1 relists Linear,
 * Notion, Neon and Atlassian through token records; the local deny list is empty. Sentry's built-in
 * hosted entry and the OAuth records below remain left out. This file proves no CLI surface lists
 * or offers those ids, and none falls back to their old hard-coded entries: `omega mcp` (help, list,
 * add, login), the onboarding connector list and `/connect` (`listConnectors`, `addConnector`),
 * the connector status receipt, and the SDK catalog the CLI re-exports.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { MCP_SERVER_CATALOG, getCatalogServer } from "@omega/core";
import { describe, expect, it } from "vitest";
import { configuredServers, mcpCommand } from "../mcp-command.js";
import { connectorCatalogStatus } from "./connector-catalog-status.js";
import { CONNECTOR_CATALOG, WITHDRAWN_CONNECTORS, addConnector, listConnectors } from "./connectors.js";

/** Built-in ids the emit still leaves out (their records require self-registering clients). */
const LEFT_OUT_BUILT_INS = ["sentry-remote"];
/** Other OAuth server ids left out by the emit's rules, not by the now-empty local deny list. */
const LEFT_OUT_BY_RULE = ["supabase", "neon-mcp", "thoughtspot", "wix", "atlassian-rovo-mcp"];
/** Left-out hosts with no listed token alternative; Neon and Atlassian share hosts with listed records. */
const HOSTS = ["mcp.sentry.dev", "mcp.supabase.com", "agent.thoughtspot.app", "mcp.wix.com"];

function withHome<T>(run: (io: { env: NodeJS.ProcessEnv; stdout: (text: string) => void; text: () => string }) => T | Promise<T>): Promise<T> {
  const home = mkdtempSync(path.join(tmpdir(), "omega-left-out-"));
  let printed = "";
  const io = { env: { OMEGA_HOME: home }, stdout: (text: string) => void (printed += text), text: () => printed };
  return Promise.resolve(run(io)).finally(() => rmSync(home, { recursive: true, force: true }));
}

const hostOf = (url: string | undefined): string | undefined => (url === undefined ? undefined : new URL(url).host);

describe("servers the OSS registry leaves out are neither listed nor offered", () => {
  it("the SDK catalog the CLI re-exports has no entry for them, so there is nothing to fall back to", () => {
    for (const id of [...LEFT_OUT_BUILT_INS, ...LEFT_OUT_BY_RULE, "slack"]) expect(getCatalogServer(id), id).toBeUndefined();
    for (const server of MCP_SERVER_CATALOG) expect(HOSTS, server.id).not.toContain(hostOf(server.url));
    for (const id of ["linear", "notion", "neon", "atlassian"]) expect(getCatalogServer(id), id).toMatchObject({ auth: "api_key" });
  });

  it("onboarding's connector list and the status receipt name none of them, and reach none of their servers", async () => {
    await withHome((io) => {
      const listed = listConnectors("user", io);
      expect(listed.map((entry) => entry.id)).toEqual(CONNECTOR_CATALOG.map((entry) => entry.id));
      for (const entry of listed) {
        expect(["sentry", "sentry-remote", "slack", ...LEFT_OUT_BY_RULE], entry.id).not.toContain(entry.id);
        expect(HOSTS, entry.id).not.toContain(hostOf(entry.server.url));
      }
      // `notion` stays offered, and only as Notion's own local server with an integration token.
      const notion = listed.find((entry) => entry.id === "notion")!;
      expect(notion.server).toEqual({ command: "npx", args: ["-y", "@notionhq/notion-mcp-server"], env: { NOTION_TOKEN: "" } });
      expect(notion.server.url).toBeUndefined();
      for (const id of ["linear", "neon", "atlassian"]) {
        expect(listed.find((entry) => entry.id === id), id).toMatchObject({ auth: "api_key", connected: false });
      }
    });
    const status = connectorCatalogStatus();
    const ids = [...(status.missingIds as string[]), ...(status.configuredIds as string[])];
    for (const id of ["sentry", "sentry-remote", "slack", ...LEFT_OUT_BY_RULE]) expect(ids, id).not.toContain(id);
    for (const id of ["linear", "neon", "atlassian"]) expect(ids, id).toContain(id);
  });

  it("/connect refuses each of them and writes nothing: a withdrawn recipe says why, any other id is unknown", async () => {
    await withHome((io) => {
      for (const id of ["sentry"]) {
        const result = addConnector(id, "user", io);
        expect(result.ok, id).toBe(false);
        expect(result.note, id).toMatch(/has no recipe: the shared catalog leaves its server out of the open-source list: /);
        expect(result.note, id).not.toMatch(/oauth_client_self_registration_only|\/mcp\b/);
        expect(WITHDRAWN_CONNECTORS.find((entry) => entry.id === id)?.reason, id).toBe("sign-in");
      }
      const slack = addConnector("slack", "user", io);
      expect(slack.ok).toBe(false);
      expect(slack.note).toBe("Slack has no recipe: the shared catalog's record does not prove the vendor lets a person register a client without a secret, while `omega mcp login` sends no client secret");
      expect(WITHDRAWN_CONNECTORS.find((entry) => entry.id === "slack")?.reason).toBe("sign-in");
      for (const id of ["sentry-remote", "clickup", "netlify", "prisma", "trello", ...LEFT_OUT_BY_RULE, "asana", "close", "google-bigquery", "hubspot"]) {
        expect(addConnector(id, "user", io), id).toEqual({ ok: false, id, note: `unknown connector "${id}"` });
      }
      expect(configuredServers("user", io)).toEqual([]);
    });
  });

  it("`omega mcp` names none of them in its help or its empty list, and never fills in a catalog server for a bare name", async () => {
    await withHome(async (io) => {
      expect(await mcpCommand(["help"], io)).toBe(0);
      expect(await mcpCommand(["list"], io)).toBe(0);
      const printed = io.text();
      for (const id of [...LEFT_OUT_BUILT_INS, ...LEFT_OUT_BY_RULE, "sentry", "slack"]) expect(printed, id).not.toMatch(new RegExp(`\\b${id}\\b`, "i"));
      for (const host of HOSTS) expect(printed, host).not.toContain(host);
      // Even relisted ids require an explicit command or URL: a bare name never fills in a server.
      const bareNames = ["linear", "notion", ...LEFT_OUT_BUILT_INS];
      for (const id of bareNames) expect(await mcpCommand(["add", id], io), id).toBe(2);
      // `omega mcp login linear` still signs in only to a server you configured yourself.
      for (const id of bareNames) expect(await mcpCommand(["login", id], io), id).toBe(1);
      expect(io.text()).toMatch(/No MCP server 'linear' in user scope\./);
      expect(configuredServers("user", io)).toEqual([]);
    });
  });
});
