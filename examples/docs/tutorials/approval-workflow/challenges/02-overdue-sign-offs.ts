// Challenge 2: remind the release manager of every sign-off that has waited longer than a day.
import { pendingSignOffs } from "../02-decide-later.ts";

export const DAY_MS = 24 * 60 * 60 * 1000;

export async function overdueSignOffs(dir: string, now = Date.now(), maxWaitMs = DAY_MS) {
  const pending = await pendingSignOffs(dir);
  return pending.filter((signOff) => now - Date.parse(signOff.runCreatedAt) > maxWaitMs);
}

export async function main(dir = ".omega/releases") {
  for (const signOff of await overdueSignOffs(dir)) {
    const title = String(signOff.input).split("\n")[0];
    console.log(`${signOff.runId} has waited since ${signOff.runCreatedAt}: ${title}`);
  }
}

if (process.argv[1] === import.meta.filename) await main();
