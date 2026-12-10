// Stand-ins for the warehouse, bank and courier APIs that "Resume after a crash" calls. Each call
// appends one line to a log file, so the check can count the calls made by a process it killed and
// by the process that resumed. `failCourier` and `hangCourier` make the courier fail or never answer.
import { appendFileSync, existsSync, readFileSync } from "node:fs";

let logFile: string | undefined;
let courierMode: "answers" | "fails" | "hangs" = "answers";

export function useServiceLog(file: string, mode: typeof courierMode = "answers"): void {
  logFile = file;
  courierMode = mode;
}

export interface ServiceCall {
  readonly service: "warehouse" | "bank" | "courier";
  readonly orderId: string;
  readonly idempotencyKey?: string;
}

function record(call: ServiceCall): void {
  if (logFile === undefined) throw new Error("call useServiceLog(file) first");
  appendFileSync(logFile, `${JSON.stringify(call)}\n`);
}

export function serviceCalls(file: string): ServiceCall[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as ServiceCall);
}

export const warehouse = {
  reserve(input: { orderId: string; sku: string }) {
    record({ service: "warehouse", orderId: input.orderId });
    return { reservationId: `res_${input.orderId}`, sku: input.sku };
  }
};

export const bank = {
  charge(input: { orderId: string; amountUsd: number }) {
    record({ service: "bank", orderId: input.orderId });
    return { chargeId: `ch_${input.orderId}`, amountUsd: input.amountUsd };
  }
};

export const courier = {
  async book(input: { orderId: string; address: string; idempotencyKey: string }) {
    record({ service: "courier", orderId: input.orderId, idempotencyKey: input.idempotencyKey });
    if (courierMode === "hangs") await new Promise(() => setInterval(() => {}, 1_000));
    if (courierMode === "fails") throw new Error("courier API returned 503");
    return { trackingId: `trk_${input.orderId}` };
  }
};
