// Options example: CreateAgentMailboxDeliveryInput, the time fields: availableAt, expiresAt and
// expectedResponseBy, with requiresAck.
import { InMemoryAgentMailboxStore } from "@omega/core";

const lead = { id: "agent:lead", kind: "agent" as const };
const worker = { id: "agent:worker", kind: "agent" as const };
const at = (time: string) => `2026-09-25T${time}:00.000Z`;

export async function main() {
  const store = new InMemoryAgentMailboxStore();
  const session = await store.saveSession({
    objective: "Nightly maintenance",
    participants: [{ endpoint: lead, role: "main" }],
    createdAt: at("09:00")
  });
  const send = (id: string, times: object) =>
    store.appendDelivery({ sessionId: session.id, createdAt: at("09:00"), ...times,
      message: { id, timestamp: at("09:00"), from: lead, to: worker, intent: "request",
        content: id } });
  await send("later", { availableAt: at("10:00") }); // (1)
  const noted = await send("noted", { expectedResponseBy: at("11:00"), requiresAck: false }); // (2)
  await send("brief", { expiresAt: at("09:45") }); // (3)

  const ids = async (filter: object) =>
    (await store.listDeliveries({ sessionId: session.id, ...filter }))
      .map((delivery) => `${delivery.message.id} (${delivery.status})`).join(", ");
  const listed = {
    "09:30 available": await ids({ now: at("09:30"), availableOnly: true }),
    "09:50 all": await ids({ now: at("09:50") }),
    "09:50 includeExpired": await ids({ now: at("09:50"), includeExpired: true }),
    "10:00 available": await ids({ now: at("10:00"), availableOnly: true })
  };
  const claims: string[] = [];
  for (const now of [at("09:50"), at("09:50"), at("10:00")]) {
    const claimed = await store.claimNextDelivery({ sessionId: session.id }, worker, { now });
    claims.push(`${now.slice(11, 16)} ${claimed?.message.id ?? "nothing"}`);
  }
  const late = await store.acknowledgeDelivery(noted.id, { // (4)
    status: "handled", by: worker, at: at("12:00") });
  return { listed, claims, noted: { requiresAck: noted.requiresAck, late: late.status } };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
