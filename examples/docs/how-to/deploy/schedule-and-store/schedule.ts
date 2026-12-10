// Schedule runs of a deployed agent from code: create a cron, list the crons and the limit, pause
// and resume the cron, then delete it.
import { connect, type RemoteAgentClient } from "@omega/sdk";

// Step 1: create a cron that runs the support entry at 09:00 Berlin time on weekdays.
export async function createCron(client: RemoteAgentClient) {
  const cron = await client.crons.create({
    entry: "support",
    schedule: "0 9 * * 1-5", // (1)
    timezone: "Europe/Berlin",
    input: "List the orders still open from yesterday."
  });
  console.log("created", cron.id, cron.schedule, cron.timezone);
  return cron;
}

// Step 2: list the deployment's crons, and the most it takes.
export async function listCrons(client: RemoteAgentClient) {
  const { crons, limit } = await client.crons.list();
  console.log(`${crons.length} of ${limit} crons`);
  for (const cron of crons) console.log(cron.id, cron.paused ? "paused" : "active");
  return { crons, limit };
}

// Step 3: pause the cron, then resume it.
export async function pauseAndResume(client: RemoteAgentClient, cronId: string) {
  const paused = await client.crons.pause(cronId);
  console.log("paused", paused.nextRunAt); // (1)
  const resumed = await client.crons.resume(cronId);
  console.log("resumed", resumed.paused);
  return { paused, resumed };
}

// Step 4: delete the cron.
export async function deleteCron(client: RemoteAgentClient, cronId: string) {
  const deleted = await client.crons.delete(cronId);
  console.log("deleted", deleted.id);
  return deleted;
}

// Step 5: connect with the deployment's URL and token, then run the steps.
export async function main(
  url = process.env.SUPPORT_BOT_URL ?? "",
  token = process.env.SUPPORT_BOT_TOKEN ?? ""
) {
  const client = connect(url, { token });
  const cron = await createCron(client);
  const listed = await listCrons(client);
  const { paused, resumed } = await pauseAndResume(client, cron.id);
  const deleted = await deleteCron(client, cron.id);
  return { cron, listed, paused, resumed, deleted };
}

if (process.argv[1] === import.meta.filename) await main();
