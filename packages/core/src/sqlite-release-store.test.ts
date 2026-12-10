import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  SqliteAgentReleaseRegistry,
  createAgentReleaseRecord,
  type AgentReleaseRecord,
  type AgentSpec
} from "./index.js";

const agent: AgentSpec = {
  id: "sqlite_release_agent",
  name: "SQLite Release Agent",
  instructions: "Ship release evidence through durable SQLite.",
  model: "echo",
  version: "2026.06.05",
  sandbox: { mode: "none" }
};

const otherAgent: AgentSpec = {
  ...agent,
  id: "sqlite_release_other_agent",
  name: "SQLite Other Release Agent"
};

async function tempDbPath(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-sqlite-releases-"));
  return path.join(dir, "releases.db");
}

describe("SqliteAgentReleaseRegistry", () => {
  const opened: SqliteAgentReleaseRegistry[] = [];
  const track = (store: SqliteAgentReleaseRegistry) => {
    opened.push(store);
    return store;
  };

  afterEach(() => {
    while (opened.length > 0) {
      try {
        opened.pop()?.close();
      } catch {
        // already closed by the test
      }
    }
  });

  it("saves, replaces, filters, and resolves latest releases", async () => {
    const store = track(await SqliteAgentReleaseRegistry.open(await tempDbPath()));
    const first = await store.saveRelease(release("first", "2026-06-05T00:00:00.000Z"));
    const second = await store.saveRelease(release("second", "2026-06-05T00:01:00.000Z"));
    const staging = await store.saveRelease(release("staging", "2026-06-05T00:02:00.000Z", "staging"));
    await store.saveRelease(release("other", "2026-06-05T00:03:00.000Z", "production", otherAgent));

    await expect(store.getRelease(first.id)).resolves.toMatchObject({
      id: first.id,
      agentId: agent.id,
      environment: "production"
    });
    await expect(store.latestRelease(agent.id, "production")).resolves.toMatchObject({ id: second.id });
    await expect(store.latestRelease(agent.id, "staging")).resolves.toMatchObject({ id: staging.id });
    expect((await store.listReleases({ agentId: agent.id })).map((item) => item.id)).toEqual([
      first.id,
      second.id,
      staging.id
    ]);
    expect((await store.listReleases({ agentId: agent.id, environment: "production", limit: 1 })).map((item) => item.id)).toEqual([
      second.id
    ]);

    const archived: AgentReleaseRecord = {
      ...first,
      status: "archived",
      fingerprint: "sqlite-release-archived-fingerprint",
      metadata: { archivedBy: "sqlite-test" }
    };
    await store.saveRelease(archived);
    await expect(store.getRelease(first.id)).resolves.toMatchObject({
      id: first.id,
      status: "archived",
      fingerprint: "sqlite-release-archived-fingerprint",
      metadata: { archivedBy: "sqlite-test" }
    });
    expect((await store.listReleases({ status: "archived" })).map((item) => item.id)).toEqual([first.id]);
  });

  it("survives a simulated restart on the same database file", async () => {
    const dbPath = await tempDbPath();
    const writer = track(await SqliteAgentReleaseRegistry.open(dbPath));
    const saved = await writer.saveRelease(release("restart", "2026-06-05T01:00:00.000Z"));
    writer.close();
    opened.pop();

    const reader = track(await SqliteAgentReleaseRegistry.open(dbPath));
    await expect(reader.getRelease(saved.id)).resolves.toMatchObject({
      id: saved.id,
      agentId: agent.id,
      environment: "production"
    });
    await expect(reader.latestRelease(agent.id, "production")).resolves.toMatchObject({ id: saved.id });
    await expect(reader.listReleases({ agentId: agent.id })).resolves.toHaveLength(1);
  });
});

function release(
  label: string,
  createdAt: string,
  environment: "development" | "staging" | "production" = "production",
  releaseAgent: AgentSpec = agent
): AgentReleaseRecord {
  return createAgentReleaseRecord({
    agent: releaseAgent,
    environment,
    policy: "development",
    label
  }, { createdAt });
}
