// Stand-ins for the warehouse, bank and carrier APIs that "Make side effects idempotent" calls. Each
// call appends one line to a log file, so the check can count the calls made by a process it killed
// and by the process that recovered. The carrier can answer, hang, or reject the address.
import { appendFileSync, existsSync, readFileSync } from "node:fs";

let logFile: string | undefined;
let carrierMode: "answers" | "hangs" | "rejects" = "answers";

export function useServiceLog(file: string, mode: typeof carrierMode = "answers"): void {
  logFile = file;
  carrierMode = mode;
}

export interface ServiceCall {
  readonly call: string;
  readonly ref: string;
  readonly idempotencyKey?: string;
}

function record(entry: ServiceCall): void {
  if (logFile === undefined) throw new Error("call useServiceLog(file) first");
  appendFileSync(logFile, `${JSON.stringify(entry)}\n`);
}

export function serviceCalls(file: string): ServiceCall[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as ServiceCall);
}

export const warehouse = {
  reserve(input: { orderId: string; sku: string; idempotencyKey: string }) {
    record({ call: "warehouse.reserve", ref: input.orderId, idempotencyKey: input.idempotencyKey });
    return { reservationId: `res_${input.orderId}` };
  },
  release(reservationId: string) {
    record({ call: "warehouse.release", ref: reservationId });
  }
};

export const bank = {
  charge(input: { orderId: string; amountUsd: number; idempotencyKey: string }) {
    record({ call: "bank.charge", ref: input.orderId, idempotencyKey: input.idempotencyKey });
    return { chargeId: `ch_${input.orderId}` };
  },
  refund(chargeId: string) {
    record({ call: "bank.refund", ref: chargeId });
  }
};

export const carrier = {
  async ship(input: { orderId: string; address: string; idempotencyKey: string }) {
    record({ call: "carrier.ship", ref: input.orderId, idempotencyKey: input.idempotencyKey });
    if (carrierMode === "hangs") await new Promise(() => setInterval(() => {}, 1_000));
    if (carrierMode === "rejects") throw new Error("carrier rejected the delivery address");
    return { trackingId: `trk_${input.orderId}` };
  }
};
