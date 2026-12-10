// The world the latency analyst works in: your metrics API, and the team's runbook. In production
// fetch_latency calls your metrics backend; here each service has fixed samples, so every run and
// every check sees the same numbers.
import { tool } from "@omega/core";

/** Latency samples in ms, per service. The p95 of each is what a correct answer reports. */
export const SAMPLES: Readonly<Record<string, readonly number[]>> = {
  checkout: [120, 95, 310, 101, 99, 250, 102, 97, 400, 110],
  search: [82, 85, 90, 88, 91, 95, 87, 84, 89, 93, 86, 92, 94, 96, 83, 97, 98, 140, 99, 900],
  media: [61, 64, 70, 66, 72, 68, 63, 65, 71, 69, 67, 62, 73, 74, 60, 75, 66, 118, 70, 640],
  payments: [], // a gap in the metrics pipeline: the query succeeds and returns nothing
  cart: [210, 190, 205, 220, 480, 199, 201, 230, 215, 208],
  inventory: [44, 47, 52, 49, 51, 46, 50, 48, 53, 45, 55, 54, 43, 56, 42, 57, 58, 91, 41, 300],
  orders: [150, 162, 158, 171, 149, 166, 155, 290, 160, 153],
  auth: [30, 28, 35, 31, 33, 29, 32, 64, 34, 27]
};

/** Services whose 1h query times out, and the one whose 1h query times out only once. */
const SLOW_1H = new Set(["checkout", "search", "media", "cart", "inventory"]);
const FLAKY_1H = new Set(["orders"]);

/** The p95 by nearest rank, computed by the check itself, never by a tool the agent wrote. */
export function measuredP95(service: string): number | undefined {
  const sorted = [...(SAMPLES[service] ?? [])].sort((a, b) => a - b);
  return sorted.length === 0 ? undefined : sorted[Math.ceil(0.95 * sorted.length) - 1];
}

/** The runbook the team keeps in memory. The context manager recalls it. */
export const RUNBOOK = [
  "Runbook, metrics: the 1h window of fetch_latency times out on large services; use 5m.",
  "Runbook, latency targets: a service's p95 should stay under 300 ms."
];

/**
 * One app's view of the metrics API. It counts calls, so a flaky query fails only once; the
 * showcase builds one app per question, so orders' 1h query times out once per question.
 */
export function metricsApi() {
  const calls: string[] = [];
  const fetchLatency = tool({
    name: "fetch_latency",
    description:
      "Latency samples in ms for one service. window: 1h for a stable estimate, 5m for the latest.",
    inputSchema: { service: "string", window: { type: "string", enum: ["1h", "5m"] } },
    annotations: { readOnly: true, risk: "low" },
    execute: ({ service, window }: { service: string; window: string }) => {
      calls.push(`${service}@${window}`);
      const earlier = calls.filter((call) => call === `${service}@1h`).length;
      if (window === "1h" && (SLOW_1H.has(service) || (FLAKY_1H.has(service) && earlier === 1))) {
        throw new Error(`the ${window} query for ${service} timed out after 30 s`);
      }
      const samples = SAMPLES[service];
      if (samples === undefined) throw new Error(`Unknown service ${service}.`);
      return [...samples];
    }
  });
  return { fetchLatency, calls };
}

