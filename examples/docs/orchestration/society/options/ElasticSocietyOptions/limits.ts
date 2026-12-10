// ElasticSocietyOptions: maxMembers, maxConcurrent, minMembers, circuitBreakerRounds, deadlineMs,
// now and signal. How big a round gets, how many run at once, and the three ways the loop stops
// early.
import { runElasticSociety, type ElasticSocietyOptions } from "@omega/core";

type Callbacks = "decomposeParallel" | "solveMember" | "collaborate" | "verify";
type Limits = Omit<ElasticSocietyOptions, Callbacks>;
const echo: ElasticSocietyOptions["solveMember"] = async (unit) => unit.id;

async function loop(limits: Limits, solve = echo) {
  let inFlight = 0;
  let peakInFlight = 0;
  const ran: string[] = [];
  const result = await runElasticSociety({
    decomposeParallel: async () => ["a", "b", "c", "d", "e"].map((id) => ({ id, subtask: id })),
    solveMember: async (unit, ctx) => {
      peakInFlight = Math.max(peakInFlight, ++inFlight);
      try {
        await new Promise((resolve) => setTimeout(resolve, 5));
        const output = await solve(unit, ctx);
        ran.push(unit.id);
        return output;
      } finally {
        inFlight -= 1;
      }
    },
    collaborate: async () => {},
    verify: async () => ({ passed: ran.length > 0, reason: "nothing ran" }),
    ...limits
  });
  return {
    accepted: result.accepted,
    rounds: result.rounds,
    peakMembers: result.peakMembers,
    peakInFlight,
    ran: [...ran].sort().join(""),
    stoppedBecause: result.accepted ? "-" : result.lastVerdict?.reason ?? "-"
  };
}

export async function main() {
  const start = Date.parse("2026-09-25T09:00:00.000Z");
  const controller = new AbortController();
  controller.abort();
  const broken = async () => { throw new Error("token expired"); };
  return {
    defaults: await loop({}),
    capped: await loop({ maxMembers: 3, maxConcurrent: 1 }), // (1)
    floor: await loop({ minMembers: 8 }), // (2)
    breaker: await loop({ circuitBreakerRounds: 2 }, broken), // (3)
    beforeDeadline: await loop({ deadlineMs: start + 60_000, now: () => start + 59_000 }), // (4)
    pastDeadline: await loop({ deadlineMs: start + 60_000, now: () => start + 61_000 }),
    aborted: await loop({ signal: controller.signal })
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
