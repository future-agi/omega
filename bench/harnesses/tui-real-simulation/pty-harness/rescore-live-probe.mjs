import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  analyzeAssistantTurn,
  evaluateLiveCapability,
  evaluateLiveForge,
  evaluateLiveSteer,
} from "./live-probe-oracle.mjs";

const input = process.argv[2];
if (input === undefined) {
  console.error("usage: node rescore-live-probe.mjs <raw-capture|probe.json>");
  process.exit(2);
}

const requested = resolve(input);
const base = requested.endsWith(".probe.json")
  ? requested.slice(0, -".probe.json".length)
  : requested;
const probePath = `${base}.probe.json`;
const turnsPath = `${base}.turns.json`;
const semanticPath = `${base}.semantic-oracle.json`;
for (const path of [base, probePath, turnsPath]) {
  if (!existsSync(path)) throw new Error(`missing live probe artifact: ${path}`);
}

const probe = JSON.parse(readFileSync(probePath, "utf8"));
const storedTurns = JSON.parse(readFileSync(turnsPath, "utf8"));
if (!["live-capability", "live-forge", "live-steer"].includes(probe.mode)) {
  throw new Error(`rescore currently supports live-capability, live-forge, and live-steer probes, got ${String(probe.mode)}`);
}

const raw = readFileSync(base, "utf8");
const turns = (storedTurns.turns ?? []).map((turn) => analyzeAssistantTurn(
  raw.slice(turn.startOffset, turn.endOffset),
  {
    id: turn.id,
    startOffset: turn.startOffset,
    endOffset: turn.endOffset,
  },
));
const oracle = probe.mode === "live-steer"
  ? evaluateLiveSteer({
      turns,
      nonce: probe.markers?.nonce,
      continuityKey: probe.markers?.continuityKey,
      forgeEnabled: probe.launch?.flags?.forgeEnabled === true,
      rsiEnabled: probe.launch?.flags?.rsiEnabled === true,
      providerScripted: probe.provider?.scripted,
      lifecycle: probe.markers?.lifecycle,
    })
  : probe.mode === "live-forge"
    ? evaluateLiveForge({
        turns,
        task: probe.markers?.dynamicTask,
        forgeEnabled: probe.launch?.flags?.forgeEnabled === true,
        rsiEnabled: probe.launch?.flags?.rsiEnabled === true,
        provider: probe.provider,
        lifecycle: probe.markers?.lifecycle,
      })
    : evaluateLiveCapability({
      turns,
      forgeEnabled: probe.launch?.flags?.forgeEnabled === true,
      rsiEnabled: probe.launch?.flags?.rsiEnabled === true,
      provider: probe.provider,
      lifecycle: probe.markers?.lifecycle,
    });
const oracleChecks = Object.fromEntries(oracle.checks.map((entry) => [entry.id, entry.pass === true]));
const previous = {
  probeOk: probe.ok === true,
  semanticOraclePass: probe.semanticOracle?.pass === true,
};
const ok = probe.why === "probe-settled" && oracle.pass === true;
const rescoredAt = new Date().toISOString();
const modeMarkers = probe.mode === "live-steer"
  ? {
      rememberSuccessful: oracleChecks.remember_succeeded === true,
      falsePremiseCorrected: oracleChecks.false_premise_corrected === true,
      nonceReturned: oracleChecks.nonce_returned_by_followup === true,
    }
  : probe.mode === "live-forge"
    ? {
        dynamicTask: probe.markers?.dynamicTask,
        initialToolSchemaVerified: oracleChecks.initial_tool_schema === true,
        frameworkStatusSuccessful: oracleChecks.successful_framework_status === true,
        forgeToolSuccessful: oracleChecks.forge_tool_succeeded === true,
        forgeTestsPassed: oracleChecks.forge_tests_passed === true,
        forgedToolAdopted: oracleChecks.forged_tool_adopted === true,
        forgedToolInvocationExactlyOnce: oracleChecks.forged_tool_invoked_exactly_once === true,
        forgedToolInvocationSuccessful: oracleChecks.forged_tool_invocation_succeeded === true,
        correctOutputProperty: oracleChecks.correct_output_property === true,
        receiptGroundedFinalOutput: oracleChecks.receipt_grounded_final_output === true,
        providerProvenance: oracle.providerProvenance,
      }
    : {
      defaultOffClaimsRejected: oracleChecks.no_unavailable_default_off_claims === true,
      providerProvenance: oracle.providerProvenance,
    };

writeFileSync(turnsPath, `${JSON.stringify({ ...storedTurns, turns, rescoredAt }, null, 2)}\n`);
writeFileSync(semanticPath, `${JSON.stringify({ ...oracle, rescoredAt }, null, 2)}\n`);
const updatedProbe = {
  ...probe,
  ok,
  semanticOracle: {
    ...probe.semanticOracle,
    pass: oracle.pass,
  },
  markers: {
    ...probe.markers,
    ok,
    oracleChecks,
    eventOrder: oracle.eventOrder,
    statusToolsSuccessful: probe.mode === "live-forge"
      ? turns[0]?.tools?.status?.framework_status?.ok === true
      : ["tooling_status", "organism_status", "framework_status", "memory_status"]
        .every((name) => turns[0]?.tools?.status?.[name]?.ok === true),
    ...modeMarkers,
    posture: turns[0]?.posture ?? null,
    semanticOraclePass: oracle.pass,
  },
  rescore: {
    at: rescoredAt,
    source: "raw-pty-assistant-slices-and-completed-tool-cards",
    previous,
  },
};
writeFileSync(probePath, `${JSON.stringify(updatedProbe, null, 2)}\n`);
console.log(JSON.stringify({ ok, pass: oracle.pass, failed: oracle.checks.filter((entry) => !entry.pass).map((entry) => entry.id), probePath }));
