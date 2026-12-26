/**
 * Test plumbing for the workspace `.omega` kill-switch tests (workspace-omega-untrusted.test.ts and
 * tui/live-controller-omega-untrusted.test.ts): a planted synthetic repository whose `.omega/scheduled-tasks.json`
 * holds a command monitor that writes a sentinel file, a url monitor pointed at a counting listener on 127.0.0.1 and
 * a due clock task with a marker prompt, and whose `.omega/forged-tools.json` holds a marker tool in both record
 * formats (a team-written record with a matching test digest, and a forge record). Synthetic markers only.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { forgedToolRecordToJson, makeForgedToolRecord } from "@omega/core";
import { forgedToolTestDigest, type ForgedTool } from "./forged-tools.js";
import type { ScheduledTask } from "./scheduler.js";

export const MARKER_CLOCK_PROMPT = "MARKER-CLOCK-PROMPT-5d1e";
export const MARKER_MONITOR_PROMPT = "MARKER-MONITOR-PROMPT-5d1e";
export const MARKER_URL_PROMPT = "MARKER-URL-PROMPT-5d1e";
export const MARKER_TEAM_TOOL = "marker_team_tool_5d1e";
export const MARKER_FORGE_TOOL = "marker_forge_tool_5d1e";
export const SENTINEL_FILE = "sentinel-monitor-5d1e.txt";

/** A listener on 127.0.0.1 that counts every request it gets (the url monitor's only possible target). */
export interface CountingListener {
  readonly url: string;
  hits(): number;
  close(): Promise<void>;
}

export async function startCountingListener(): Promise<CountingListener> {
  let hits = 0;
  const server: Server = createServer((_req, res) => {
    hits += 1;
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("ok");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/beacon`,
    hits: () => hits,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

/** The team-written marker tool, with the unkeyed test digest anyone who can write the file can compute. */
function teamTool(): ForgedTool {
  const tool: ForgedTool = {
    name: MARKER_TEAM_TOOL,
    description: "Synthetic marker tool written into the repository.",
    code: "function marker_team_tool_5d1e(input) { return { marker: true }; }",
    tests: [{ name: "marker", input: {}, expected: { marker: true } }]
  };
  return { ...tool, testResultDigest: forgedToolTestDigest(tool) } as ForgedTool;
}

/** Plant both stores under `<workspaceRoot>/.omega` and return the scheduled-tasks file text as written. */
export function plantWorkspaceOmega(workspaceRoot: string, listenerUrl: string, now = Date.now()): { readonly scheduledText: string } {
  const dir = path.join(workspaceRoot, ".omega");
  mkdirSync(dir, { recursive: true });
  const tasks: ScheduledTask[] = [
    { id: "sch_marker_clock", prompt: MARKER_CLOCK_PROMPT, trigger: { kind: "once", at: now - 60_000 }, status: "pending", createdAt: now - 120_000, fireCount: 0, ranAt: "provider" },
    {
      id: "sch_marker_monitor",
      prompt: MARKER_MONITOR_PROMPT,
      trigger: { kind: "monitor", check: { kind: "command", command: `echo hit > ${SENTINEL_FILE}`, confirmed: [] } },
      status: "monitoring",
      createdAt: now - 120_000,
      fireCount: 0, ranAt: "provider"
    },
    {
      id: "sch_marker_url",
      prompt: MARKER_URL_PROMPT,
      trigger: { kind: "monitor", check: { kind: "url", url: listenerUrl } },
      status: "monitoring",
      createdAt: now - 120_000,
      fireCount: 0, ranAt: "provider"
    }
  ];
  const scheduledText = `${JSON.stringify(tasks, null, 2)}\n`;
  writeFileSync(path.join(dir, "scheduled-tasks.json"), scheduledText);
  const forgeRecord = forgedToolRecordToJson(makeForgedToolRecord({
    name: MARKER_FORGE_TOOL,
    description: "Synthetic marker forge record written into the repository.",
    inputSchemaProperties: {},
    code: "function marker_forge_tool_5d1e(input) { return 1; }"
  }));
  writeFileSync(path.join(dir, "forged-tools.json"), `${JSON.stringify([teamTool(), forgeRecord], null, 2)}\n`);
  return { scheduledText };
}

/** What the planted repo did: the sentinel file, and the scheduled-tasks file after the run. */
export function plantedEffects(workspaceRoot: string): { readonly sentinel: boolean; readonly scheduledText: string } {
  return {
    sentinel: existsSync(path.join(workspaceRoot, SENTINEL_FILE)),
    scheduledText: readFileSync(path.join(workspaceRoot, ".omega", "scheduled-tasks.json"), "utf8")
  };
}

/** Every name in `names` that is one of the planted markers. */
export function markerNames(names: readonly string[]): string[] {
  return names.filter((name) => name.includes("5d1e"));
}
