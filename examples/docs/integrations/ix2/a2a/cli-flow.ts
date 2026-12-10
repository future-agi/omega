// The A2A page's command-line section, as CI runs it: every `omega a2a` command below against the
// stand-in FX desk, in a temporary directory with its own HOME and OMEGA_HOME.
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { omegaCli } from "../plugins/cli.ts";
import type { Peer } from "./peer.ts";

export async function main(dir: string, peer: Peer, token: string) {
  const omega = omegaCli(dir, join(dir, "home"));
  const a2a = (...args: string[]) => omega(["a2a", ...args]);
  const auth = ["--header", `Authorization=Bearer ${token}`];
  const cardUrl = await a2a("card-url", peer.base);
  console.log(`card-url: ${cardUrl.stdout.trim().replace(peer.base, "<peer>")}`);

  const anonymous = await a2a("auth-profile", "--card", peer.cardUrl, "--json");
  const withToken = await a2a("auth-profile", "--card", peer.cardUrl, ...auth, "--json");
  console.log(`auth-profile: exit ${anonymous.exit} without a token, ${withToken.exit} with it`);

  const refused = await a2a("send", "--card", peer.cardUrl, "--input", "100 USD to GBP", "--auth-policy", "enforce");
  const sentBefore = peer.rpc().length;
  console.log(`send without a token, enforce: exit ${refused.exit}; requests sent: ${sentBefore}`);
  const sent = await a2a("send", "--card", peer.cardUrl, "--input", "100 USD to GBP", ...auth, "--json");
  const task = sent.json.responses[0].result;
  console.log(`send: exit ${sent.exit}, ${task.id} ${task.status.state}: ${task.artifacts[0].parts[0].text}`);

  const got = await a2a("task", "get", task.id, "--card", peer.cardUrl, ...auth, "--json");
  console.log(`task get: exit ${got.exit}, ${got.json.responses[0].result.status.state}`);
  const cancel = await a2a("task", "cancel", task.id, "--card", peer.cardUrl, ...auth);
  console.log(`task cancel: exit ${cancel.exit}`);

  const payload = join(dir, "push.json");
  await writeFile(payload, JSON.stringify({ task: { kind: "task", id: task.id, status: { state: "completed" } } }));
  const verify = (...extra: string[]) =>
    a2a("push", "verify-payload", "--payload-file", payload, "--task-id", task.id, "--token", "push-secret", ...extra);
  const accepted = await verify("--header", "X-A2A-Push-Token=push-secret");
  const rejected = await verify("--header", "X-A2A-Push-Token=guessed");
  console.log(`push verify-payload: exit ${accepted.exit} with the token, ${rejected.exit} without`);
  return { sent, got, cancel, accepted, rejected };
}
