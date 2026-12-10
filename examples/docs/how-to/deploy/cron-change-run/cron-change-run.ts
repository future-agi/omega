// Change a support-bot cron, run it now while paused, then resume its schedule.
import { connect, RemoteAgentError, type RemoteAgentClient } from "@omega/sdk";

// Step 1: create an annual reminder, or use the id of a cron you already own.
export async function createCron(client: RemoteAgentClient) {
  return client.crons.create({
    entry: "support",
    schedule: "0 0 1 1 *",
    timezone: "UTC",
    input: "Where is order 7?",
    metadata: { topic: "orders", legacy: true }
  });
}

// Step 2: replace the schedule, time zone, input and metadata in one update.
export async function changeCron(client: RemoteAgentClient, cronId: string) {
  return client.crons.update(cronId, {
    schedule: "0 9 1 7 *",
    timezone: "America/New_York",
    input: "Where is order 42?",
    metadata: { topic: "shipping" } // Replaces metadata; "legacy" is not retained.
  });
}

// Step 3: pause scheduled firings. The view shows nextRunAt: null while paused.
export async function pauseCron(client: RemoteAgentClient, cronId: string) {
  return client.crons.pause(cronId);
}

// Step 4: start once now, even paused; retry the same request with the same key.
export async function runNow(
  client: RemoteAgentClient, cronId: string, key = "support-reminder-now-1"
) {
  const run = await client.crons.run(cronId, { idempotencyKey: key });
  const replay = await client.crons.run(cronId, { idempotencyKey: key });
  // Run-now starts a background run. Join it to read the completed result.
  const finished = await client.runs.join(run.id);
  const after = await client.crons.get(cronId);
  return { run, replay, finished, after };
}

// Step 5: resume scheduled firings; run-now itself did not resume or reschedule them.
export async function resumeCron(client: RemoteAgentClient, cronId: string) {
  return client.crons.resume(cronId);
}

// Step 6: run-now refuses a fresh thread that must be deleted on completion.
export async function refuseDeletedThread(client: RemoteAgentClient) {
  const cron = await client.crons.create({
    entry: "support", schedule: "0 0 1 1 *", input: "Where is order 7?",
    newThread: true, onRunCompleted: "delete"
  });
  try {
    await client.crons.pause(cron.id);
    await client.crons.run(cron.id, { idempotencyKey: "delete-thread-now" });
    throw new Error("Expected run-now to be unavailable");
  } catch (error) {
    if (!(error instanceof RemoteAgentError) || error.code !== "cron_run_unavailable") throw error;
    return { status: error.status, code: error.code }; // 409, cron_run_unavailable
  } finally {
    await client.crons.delete(cron.id);
  }
}

// Step 7: a changed input is a different request. Use a new key for a new manual run.
export async function refuseChangedInput(client: RemoteAgentClient) {
  const cron = await createCron(client);
  try {
    await client.crons.pause(cron.id);
    const run = await client.crons.run(cron.id, { idempotencyKey: "before-input-change" });
    const first = await client.runs.join(run.id);
    await client.crons.update(cron.id, { input: "Where is order 99?" });
    let refusal;
    try {
      await client.crons.run(cron.id, { idempotencyKey: "before-input-change" });
      throw new Error("Expected the reused key to be refused");
    } catch (error) {
      if (!(error instanceof RemoteAgentError) || error.code !== "idempotency_conflict") {
        throw error;
      }
      refusal = { status: error.status, code: error.code }; // 422, idempotency_conflict
    }
    const next = await client.crons.run(cron.id, { idempotencyKey: "after-input-change" });
    const fresh = await client.runs.join(next.id);
    return { first, refusal, fresh };
  } finally {
    await client.crons.delete(cron.id);
  }
}

// Step 8: connect and run the steps. The main reminder is left resumed.
export async function main(
  url = process.env.OMEGA_URL ?? "", token = process.env.OMEGA_TOKEN ?? ""
) {
  const client = connect(url, { token });
  const created = await createCron(client);
  const changed = await changeCron(client, created.id);
  const paused = await pauseCron(client, created.id);
  const now = await runNow(client, created.id);
  const resumed = await resumeCron(client, created.id);
  const unavailable = await refuseDeletedThread(client);
  const conflict = await refuseChangedInput(client);
  return { created, changed, paused, now, resumed, unavailable, conflict };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main()));
