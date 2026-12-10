// Verification options, keep-best and calibration: how the ratchet ranks attempts, what `eq`
// changes, and what a calibration record keeps.
import {
  buildCalibrationRecord,
  compareMerit,
  createKeepBestRatchet,
  meritFromVerdict
} from "@omega/core";

export async function main() {
  const lines: string[] = [];
  const ratchet = createKeepBestRatchet<{ commit: string }>({
    eq: (a, b) => a.commit === b.commit // (1)
  });
  const attempts = [
    { commit: "a1", merit: meritFromVerdict("fail", { strongPassed: 3 }) },
    { commit: "b2", merit: meritFromVerdict("insufficient", { weakPassed: 4 }) },
    { commit: "c3", merit: meritFromVerdict("pass", { strongPassed: 2, size: 900 }) },
    { commit: "d4", merit: meritFromVerdict("pass", { strongPassed: 2, size: 1200 }) },
    { commit: "e5", merit: meritFromVerdict("pass", { strongPassed: 2, size: 900 }) }
  ];
  for (const { commit, merit } of attempts) {
    const kept = ratchet.record({ commit }, merit); // (2)
    lines.push(`${commit}: ${kept ? "new best" : "kept previous"}`);
  }
  lines.push(`best ${ratchet.best()!.ref.commit} (attempt ${ratchet.best()!.attempt}); ` +
    `current e5 is best: ${ratchet.currentIsBest({ commit: "e5" })}; recorded ${ratchet.count()}`);
  lines.push(`unknown size loses a tie: ${compareMerit(meritFromVerdict("pass"),
    meritFromVerdict("pass", { size: 10 })) < 0}`); // (3)

  const record = buildCalibrationRecord({ // (4)
    task: "x".repeat(150),
    selfVerified: true,
    strongVerified: false,
    strongChecksExpected: true,
    decisiveKinds: [],
    lastReason: "y".repeat(250),
    examplesExtracted: 2
  });
  const sizes = `task ${record.task.length} chars, reason ${record.lastReason!.length} chars`;
  lines.push(`calibration: ${sizes}, ` +
    `decisive ${record.decisive}, miscalibrated ${record.miscalibrated}`);
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
