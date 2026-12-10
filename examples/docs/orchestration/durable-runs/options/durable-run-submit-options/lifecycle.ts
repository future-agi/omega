// DurableRunSubmitOptions and DurableRunResumeOptions: submit a run paused, with a reason and
// metadata, then release it with new input. Also shows pause, waitForInput and cancel on runs that
// are not running, and the refusal to park one that is.
import { DurableRunController, createOmega, createProviderFromModel } from "@omega/core";

export async function main() {
  const app = createOmega({ providers: [createProviderFromModel("openai:gpt-4o-mini")] });
  const controller = new DurableRunController({ runtime: app.runtime });
  const refunds = {
    id: "refund-writer",
    name: "Refund writer",
    instructions: "Write the refund confirmation in one sentence.",
    model: "openai:gpt-4o-mini",
    tools: []
  };

  const held = await controller.submit(refunds, { input: "Refund order 88." }, {
    paused: true, // (1)
    reason: "Waiting for the fraud check.",
    metadata: { ticket: "T-88" }
  });
  const released = await controller.resume(held.id, { // (2)
    input: { input: "Refund order 88: fraud check passed." },
    metadata: { checkedBy: "fraud-bot" }
  });

  const other = await controller.submit(refunds, { input: "Refund order 91." });
  const parked = await controller.waitForInput(other.id, "Need the bank details."); // (3)
  const cancelled = await controller.cancel(other.id, "Customer withdrew the request.");

  const busy = await controller.submit(refunds, { input: "Refund order 95." });
  await controller.claim(busy.id); // (4)
  let refused = "";
  try {
    await controller.waitForInput(busy.id);
  } catch (error) {
    refused = (error as Error).message;
  }
  return { held, released, parked, cancelled, refused };
}

if (process.argv[1] === import.meta.filename) await main();
