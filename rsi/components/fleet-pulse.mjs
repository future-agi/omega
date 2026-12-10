#!/usr/bin/env node
// fleet-pulse - pure planner for the fleet's periodic self-maintenance heartbeat.
//
// Same pattern as matrix-autopilot: this component only DECIDES; omega-fleet's
// recover() executes the returned actions. One pulse plans:
//   - genome generation update from measured fresh-solve fitness (A8, via
//     promotion-observer -> matrix-evolution.nextGeneration)
//   - statistically CONFIRMED post-promotion regression -> demote-source
//     (Wilson bounds, fail-closed; a noisy dip or thin evidence never demotes)
//   - an autopilot one-shot cycle when no autopilot is alive (promotions and
//     stale questions get served even after the daemon/screen dies)
//   - a keepalive loop when none is running (the pulse itself stays scheduled)

import { fileURLToPath } from "node:url";
import { observePromotionHealth, updateGenomeFromObservation, windowedFitness } from "./promotion-observer.mjs";

export const FLEET_PULSE_PROTOCOL = "omega-fleet-pulse/v0";

function ts(value) {
  const t = Date.parse(String(value || ""));
  return Number.isFinite(t) ? t : NaN;
}

export function latestActivatedPromotion(matrixEvents = []) {
  let latest = null;
  for (const event of Array.isArray(matrixEvents) ? matrixEvents : []) {
    if (!event || event.kind !== "source-promotion" || event.activated !== true) continue;
    if (!latest || (ts(event.ts) || 0) > (ts(latest.ts) || 0)) latest = event;
  }
  return latest;
}

export function demotionAfter(matrixEvents = [], promotionTs = "") {
  const cut = ts(promotionTs);
  if (!Number.isFinite(cut)) return null;
  for (const event of Array.isArray(matrixEvents) ? matrixEvents : []) {
    if (!event || event.kind !== "source-demotion") continue;
    if ((ts(event.ts) || 0) >= cut) return event;
  }
  return null;
}

export function planFleetPulse({
  genomeState = {},
  ledgerRows = [],
  matrixEvents = [],
  autopilotAlive = false,
  keepaliveAlive = false,
  now = new Date().toISOString(),
} = {}, opts = {}) {
  const actions = [];
  const nowMs = ts(now) || Date.now();
  const fitWindowMs = Math.max(1, Number(opts.fitnessWindowMs ?? 6 * 60 * 60 * 1000));

  // A8 — genome generation from measured fresh-solve fitness in the recent window.
  const recentFitness = windowedFitness(ledgerRows, { sinceMs: nowMs - fitWindowMs, untilMs: nowMs + 1 });
  const genomeNext = updateGenomeFromObservation(genomeState, { after: recentFitness }, { minDelta: Number(opts.genomeMinDelta ?? 0.01) });
  if (genomeNext.climbed) {
    actions.push({ kind: "write-genome", genome: { ...genomeState, generation: genomeNext.generation, bestScores: genomeNext.bestScores }, observedScore: genomeNext.observedScore, reason: genomeNext.reason });
  }

  // Wilson regression watch on the newest ACTIVATED promotion. Guards: skip if
  // already demoted (or a demotion was attempted), and skip promotions older
  // than maxPromotionAgeMs — regression watch is for FRESH promotions; blaming
  // an old promotion for today's environment is the Price-equation trap.
  const promotion = latestActivatedPromotion(matrixEvents);
  const promotionAgeMs = promotion ? nowMs - (ts(promotion.ts) || 0) : Infinity;
  const maxPromotionAgeMs = Math.max(1, Number(opts.maxPromotionAgeMs ?? 12 * 60 * 60 * 1000));
  let observation = null;
  if (promotion && promotionAgeMs <= maxPromotionAgeMs && !demotionAfter(matrixEvents, promotion.ts)) {
    observation = observePromotionHealth({ ledgerRows, promotionTs: promotion.ts, now }, opts.observer || {});
    if (observation.shouldDemote) {
      actions.push({
        kind: "demote-source",
        proposalId: promotion.proposalId || null,
        promotionTs: promotion.ts,
        reason: observation.reason,
        evidence: { before: observation.before, after: observation.after, decision: observation.decision },
      });
    }
  }

  if (!autopilotAlive) actions.push({ kind: "run-autopilot-cycle" });
  if (!keepaliveAlive) actions.push({ kind: "start-keepalive" });

  return {
    protocol: FLEET_PULSE_PROTOCOL,
    ts: now,
    recentFitness,
    genome: { generation: genomeNext.generation, climbed: genomeNext.climbed === true, reason: genomeNext.reason },
    observation,
    actions,
  };
}

export function runFleetPulseSelftest() {
  let pass = 0, fail = 0;
  const ok = (name, cond) => { if (cond) pass++; else { fail++; console.error("[fleet-pulse] FAIL " + name); } };
  const mk = (minOffset, solved, fresh = true) => ({
    ts: new Date(Date.parse("2026-01-01T12:00:00Z") + minOffset * 60000).toISOString(),
    benchmark: "arc", solved, fresh, task: "arc_t" + minOffset, // distinct task per row (honest per-task counting)
  });
  const now = "2026-01-01T14:00:00Z";

  // Genome climbs on first measured fitness; autopilot + keepalive actions fire when dead.
  const p1 = planFleetPulse({
    genomeState: { generation: 0, bestScores: {} },
    ledgerRows: Array.from({ length: 10 }, (_, i) => mk(i * 10, i % 2 === 0)),
    matrixEvents: [],
    autopilotAlive: false,
    keepaliveAlive: false,
    now,
  });
  ok("genome climbs on first fitness", p1.actions.some((a) => a.kind === "write-genome" && a.genome.generation === 1));
  ok("autopilot cycle planned when dead", p1.actions.some((a) => a.kind === "run-autopilot-cycle"));
  ok("keepalive planned when dead", p1.actions.some((a) => a.kind === "start-keepalive"));

  // Confirmed regression after an activated promotion -> demote.
  const regressionRows = [
    ...Array.from({ length: 10 }, (_, i) => mk(-110 + i * 10, i !== 0)),
    ...Array.from({ length: 10 }, (_, i) => mk(5 + i * 10, i === 0)),
  ];
  const p2 = planFleetPulse({
    genomeState: { generation: 3, bestScores: { overall: 0.9 } },
    ledgerRows: regressionRows,
    matrixEvents: [{ kind: "source-promotion", activated: true, ts: "2026-01-01T12:00:00Z", proposalId: "src-x" }],
    autopilotAlive: true,
    keepaliveAlive: true,
    now,
  });
  ok("confirmed regression plans demote-source", p2.actions.some((a) => a.kind === "demote-source" && a.proposalId === "src-x"));
  ok("regression evidence carries Wilson decision", p2.actions.find((a) => a.kind === "demote-source").evidence.decision.challengerLo != null);
  ok("no autopilot/keepalive actions when alive", !p2.actions.some((a) => a.kind === "run-autopilot-cycle" || a.kind === "start-keepalive"));

  // Already-demoted promotion is not demoted again.
  const p3 = planFleetPulse({
    ledgerRows: regressionRows,
    matrixEvents: [
      { kind: "source-promotion", activated: true, ts: "2026-01-01T12:00:00Z", proposalId: "src-x" },
      { kind: "source-demotion", ts: "2026-01-01T13:00:00Z" },
    ],
    autopilotAlive: true, keepaliveAlive: true, now,
  });
  ok("dedupes demotion", !p3.actions.some((a) => a.kind === "demote-source"));

  // Healthy fleet after promotion -> no demote.
  const healthyRows = [
    ...Array.from({ length: 10 }, (_, i) => mk(-110 + i * 10, i % 2 === 0)),
    ...Array.from({ length: 10 }, (_, i) => mk(5 + i * 10, i % 2 === 0)),
  ];
  const p4 = planFleetPulse({
    ledgerRows: healthyRows,
    matrixEvents: [{ kind: "source-promotion", activated: true, ts: "2026-01-01T12:00:00Z" }],
    autopilotAlive: true, keepaliveAlive: true, now,
  });
  ok("healthy fleet is left alone", !p4.actions.some((a) => a.kind === "demote-source"));

  console.log("[fleet-pulse-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runFleetPulseSelftest() ? 0 : 1;
}
