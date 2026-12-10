// A personal agent's process record: a controller writes it to a state file as the agent starts,
// beats, opens sessions and binds channels, and `omega personal health` and `recover` read it back.
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FilePersonalAgentProcessStore, PersonalAgentProcessController } from "@omega/core";

/** `omega` is this checkout's built CLI. */
const CLI = fileURLToPath(new URL("../../../../../packages/cli/dist/index.js", import.meta.url));
const omega = (...args: string[]) =>
  spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });

export async function main() {
  const state = join(mkdtempSync(join(tmpdir(), "personal-state-")), "personal-process.json");
  const store = new FilePersonalAgentProcessStore(state);
  const controller = new PersonalAgentProcessController(store);

  const agent = { id: "operator", name: "Personal Operator", instructions: "", model: "echo" };
  const started = await controller.start({ agent, pid: process.pid });
  await controller.heartbeat(started.id);
  const session = { kind: "local", title: "Inbox triage" } as const;
  const withSession = await controller.openSession(started.id, session);
  await controller.bindChannel(started.id, { connectorId: "channel.webchat", channelId: "web-1" });
  const record = await controller.appendEvent(started.id, {
    kind: "task.done", message: "Triaged 12 messages.", sessionId: withSession.sessions[0]!.id
  });
  console.log(`${record.status}: ${record.sessions.length} session, ` +
    `${record.channelBindings.length} channel, ${record.events.length} events`);

  const healthRun = omega("personal", "health", "--state", state, "--no-probe", "--json");
  const health = JSON.parse(healthRun.stdout);
  const checks = health.health.checks.map((check: { id: string; status: string }) =>
    `${check.id}=${check.status}`);
  console.log(`health: ${health.health.status} (${checks.join(", ")})`);

  await store.update(started.id, { heartbeatAt: "2026-01-01T00:00:00.000Z" }); // a missed heartbeat
  const stale = omega("personal", "health", "--state", state, "--no-probe", "--json");
  const staleStatus = JSON.parse(stale.stdout).health.status;
  console.log(`after a missed heartbeat: ${staleStatus}, exit ${stale.status}`);
  const recover = JSON.parse(omega("personal", "recover", "--state", state, "--json").stdout);
  for (const action of recover.recovery.actions) {
    console.log(`recover: ${action.mode} ${action.id}`);
  }
  const start = omega("personal", "start");
  console.log(`omega personal start: exit ${start.status}`);
  return { record, health, recover };
}

if (process.argv[1] === import.meta.filename) await main();
