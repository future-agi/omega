// DefineTeamProtocolOptions: preset and id. A preset is a ready-made set of fields; the fields you
// set next to it override the preset's values, and id names the judges. Each preset is checked
// against the same two-agent team, defined under that preset (evaluate-protocol.ts).
import { teamProtocol } from "@omega/core";
import { evaluateProtocol } from "../../evaluate-protocol.ts";

const summarize = (lines: string[]) => {
  const failed = lines
    .filter((line) => line.includes(": FAIL"))
    .map((line) => line.split(":")[0]!.split(".").slice(1).join("."));
  const list = failed.length ? `: ${failed.join(", ")}` : "";
  return `${lines.length} judges, ${failed.length} failed${list}`;
};

export async function main() {
  const presets = {
    compact: summarize(await evaluateProtocol("compact", [], "compact")), // (1)
    "handoff-review": summarize(await evaluateProtocol("handoff-review", [], "handoff-review")),
    "governed-deliberation": summarize(await evaluateProtocol("governed-deliberation", [], "governed-deliberation")),
    "governed-deliberation, team not governed": summarize(await evaluateProtocol("governed-deliberation")) // (2)
  };
  const tuned = teamProtocol({ preset: "handoff-review", id: "changelog", maxFanout: 1 }); // (3)
  const bare = teamProtocol({ maxMessages: 20 }); // (4)
  return {
    presets,
    tuned: { id: tuned.id, maxFanout: tuned.maxFanout, minHandoffs: tuned.minHandoffs },
    bare: { id: bare.id, fields: Object.keys(bare).sort() }
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
