// Add many rows to a local dataset from TypeScript and read back a filtered set, without a model API key.
import { randomUUID } from "node:crypto";
import { connect, RemoteAgentError, type RemoteAgentClient } from "@omega/sdk";

const clientFor = (url: string, token: string) => connect(url, { token });

// Step 1: add rows in batches. The first rows make the dataset; each batch is added whole or not at all.
export async function addRows(client: RemoteAgentClient, name: string, uploadId: string, signal?: AbortSignal) {
  const rows = [
    { input: { question: "Where is order 42?", tier: "gold" }, output: "In transit", split: "train" },
    { input: { question: "Can I change my address?", tier: "free" }, output: "Yes, before it ships", split: "train" },
    { input: { question: "Refund for order 7?", tier: "gold" }, output: { action: "refund" }, split: "test" },
    { input: { question: "Is there a student discount?", tier: "free" }, split: "test" },
    { input: { question: "How do I reset my password?", tier: "gold" }, output: { action: "reset" } }
  ];
  const result = await client.datasets.addRows(name, rows, { batchSize: 2, idempotencyKey: uploadId, ...(signal && { signal }) });
  if (!result.complete) {
    for (const failed of result.errors) {
      console.error(`rows ${failed.firstRow} to ${failed.firstRow + failed.rowCount - 1}: ${failed.error.message}`);
    }
  }
  return result; // First upload: added: 5, batches: 3, replayed: 0.
}

// Step 2: a refused first batch adds nothing and throws, like any other call.
export async function refusedFirstBatch(url: string, name: string) {
  const wrongToken = connect(url, { token: randomUUID() });
  try {
    await wrongToken.datasets.addRows(name, [{ input: "hello" }]);
    return undefined;
  } catch (error) {
    if (!(error instanceof RemoteAgentError)) throw error;
    return { status: error.status, code: error.code }; // { status: 401, code: "invalid_token" }
  }
}

// Step 3: read the rows of one split, or the rows whose input or output contains some JSON.
// The client reads the whole dataset, then filters it.
export async function filterRows(client: RemoteAgentClient, name: string) {
  const test = await client.datasets.get(name, { rows: { split: "test" } });
  const gold = await client.datasets.get(name, { rows: { input: { tier: "gold" } } });
  const refunds = await client.datasets.get(name, { rows: { output: { action: "refund" } } });
  const questions = (dataset: { rows: readonly { input: unknown }[] }) =>
    dataset.rows.map((row) => (row.input as { question: string }).question);
  return { test: questions(test), gold: questions(gold), refunds: questions(refunds) };
}

// Step 4: run all steps. The dataset stays so you can open it in Studio.
export async function main(
  url = process.env.OMEGA_URL ?? "",
  token = process.env.OMEGA_TOKEN ?? "",
  name = `support-questions-js-${randomUUID().slice(0, 8)}`,
  uploadId: string = randomUUID()
) {
  const client = clientFor(url, token);
  const added = await addRows(client, name, uploadId);
  if (process.argv[1] === import.meta.filename) {
    console.error(`Initial call: added=${added.added}, replayed=${added.replayed}, complete=${added.complete}`);
  }
  const replay = added.complete ? await addRows(client, name, uploadId) : null;
  const refused = await refusedFirstBatch(url, name);
  const filtered = await filterRows(client, name);
  return { name, added, replay, refused, filtered };
}

if (process.argv[1] === import.meta.filename) {
  const { OMEGA_DATASET, OMEGA_UPLOAD_ID } = process.env;
  if (Boolean(OMEGA_DATASET) !== Boolean(OMEGA_UPLOAD_ID)) throw new Error("Set both OMEGA_DATASET and OMEGA_UPLOAD_ID, or omit both.");
  const name = OMEGA_DATASET || `support-questions-js-${randomUUID().slice(0, 8)}`;
  const uploadId = OMEGA_UPLOAD_ID || randomUUID();
  if (!OMEGA_UPLOAD_ID) console.error(`Save for replay: OMEGA_DATASET=${name} OMEGA_UPLOAD_ID=${uploadId}`);
  console.log(JSON.stringify(await main(undefined, undefined, name, uploadId)));
}
