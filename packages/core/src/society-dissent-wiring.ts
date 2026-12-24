/**
 * Wires the harness-os dissent register and integrator receipt into a society run.
 *
 * A member artifact the criterion verifier did not confirm (the skeptic of a wave) is raised too, against the artifact
 * itself and carried unresolved. Under `assignmentPolicy: "debate"`, every debater whose final answer is outside the kept
 * answer's cluster of equivalent answers (`SocietyDebateRecord.clusters`) is a dissenter: its answer is raised on a
 * {@link DissentRegister} against the kept one, and its grounds say so when no cluster had a majority. At the end of the run the integrator signs a
 * synthesis receipt that disposes each open dissent as `overruled` and carries a minority report, and the report is
 * appended to the merged artifact, so the disagreement reaches the answer a reader gets instead of being voted away.
 *
 * @module society-dissent-wiring
 */

import { createDissentRegister, type DissentRecord, type DissentRegister } from "./harness-os/society/dissent.js";
import { buildSynthesisReceipt, type MinorityReportEntry, type SynthesisReceipt } from "./harness-os/society/integration.js";
import type { SocietyDebateRecord } from "./society-debate.js";
import type { AgentProcessRefInput } from "./harness-os-contracts.js";

/** Turns dissent capture on for a society run. */
export interface SocietyDissentRuntimeOptions {
  /** Explicit opt-in. */
  readonly enabled: true;
  /** A register to raise into (for example a durable one with a `filePath`). Default: an in-memory register for this run. */
  readonly register?: DissentRegister;
  /** The integrator that signs the synthesis receipt. Default: `sr-coordinator`. */
  readonly integrator?: AgentProcessRefInput;
}

/** What a run with dissent capture reports. */
export interface SocietyDissentOutcome {
  /** Every dissent raised in this run, with the status it ended in. */
  readonly records: readonly DissentRecord[];
  /** The integrator's receipt: each dissent is disposed, none is dropped. */
  readonly synthesis: SynthesisReceipt;
  /** Who disagreed with the kept answers, what they said and why it was not adopted. */
  readonly minorityReport: readonly MinorityReportEntry[];
}

const CLIP = 600;
const clip = (text: string): string => (text.length > CLIP ? `${textStart(text, CLIP)}...` : text);
const same = (a: string, b: string): boolean => a.replace(/\s+/g, " ").trim().toLowerCase() === b.replace(/\s+/g, " ").trim().toLowerCase();

export interface SocietyDissentRecorder {
  /** Raises a dissent for each debater whose final answer is outside the kept answer's cluster. */
  recordDebate(debate: SocietyDebateRecord): void;
  /** Raises a dissent for a member artifact the criterion verifier (the skeptic of a wave) did not confirm. */
  recordVerifierRejection(input: { readonly subtaskId: string; readonly memberId: string; readonly artifact: string; readonly reason: string }): void;
  /** Disposes every open dissent on a signed receipt; `undefined` when nobody dissented. */
  finalize(input: { readonly societyId: string; readonly mergedArtifact: string }): { readonly outcome: SocietyDissentOutcome; readonly artifact: string } | undefined;
}

/** Creates the recorder one run uses. */
export function createSocietyDissentRecorder(societyId: string, options: SocietyDissentRuntimeOptions): SocietyDissentRecorder {
  const register = options.register ?? createDissentRegister({ societyId });
  const raised: string[] = [];
  return {
    recordDebate(debate) {
      const finalRound = debate.rounds[debate.rounds.length - 1];
      // The kept answer's cluster agrees with it, whatever its wording; a record without clusters compares text.
      const keptCluster = (debate.clusters as SocietyDebateRecord["clusters"] | undefined)?.find((members) => members.includes(debate.winner.memberId));
      const noMajority = debate.decidedBy === "owner-fallback" ? " (no majority; the owner's answer was kept as a fallback)" : "";
      for (const answer of finalRound?.answers ?? []) {
        if (answer.error !== undefined || answer.answer.length === 0) continue;
        if (answer.memberId === debate.winner.memberId) continue;
        if (keptCluster !== undefined ? keptCluster.includes(answer.memberId) : same(answer.answer, debate.winner.answer)) continue;
        const record = register.raise({
          raisedBy: { kind: "agent", id: answer.memberId, status: "stopped" },
          targetClaim: clip(debate.winner.answer),
          grounds: `${answer.memberId} answered differently on ${debate.subtaskId}${noMajority}: ${clip(answer.answer)}`,
          severity: "objection",
          claimKey: `debate:${debate.subtaskId}`,
          metadata: { subtaskId: debate.subtaskId, decidedBy: debate.decidedBy, keptBy: debate.winner.memberId }
        });
        raised.push(record.id);
      }
    },
    recordVerifierRejection({ subtaskId, memberId, artifact, reason }) {
      const record = register.raise({
        raisedBy: { kind: "worker", id: "criterion-verifier", status: "stopped" },
        targetClaim: clip(artifact),
        grounds: `the criterion verifier did not confirm ${memberId}'s answer to ${subtaskId}: ${clip(reason)}`,
        severity: "objection",
        claimKey: `verifier:${subtaskId}`,
        metadata: { subtaskId, memberId, source: "criterion-verifier" }
      });
      raised.push(record.id);
    },
    finalize({ societyId: id, mergedArtifact }) {
      const records = raised.map((dissentId) => register.get(dissentId)!);
      const open = register.listOpen();
      if (open.length === 0) return undefined;
      const synthesis = buildSynthesisReceipt({
        societyId: id,
        integrator: options.integrator ?? { kind: "agent", id: "sr-coordinator", status: "stopped" },
        synthesis: { text: mergedArtifact.length > 0 ? mergedArtifact : "(empty)" },
        register,
        dissentsConsidered: open.map((d) => {
          const fromVerifier = d.raisedBy.id === "criterion-verifier";
          return {
            dissentId: d.id,
            disposition: fromVerifier ? "carried-unresolved" as const : "overruled" as const,
            grounds: fromVerifier ? "the answer is kept as advisory; the verifier's doubt travels with it" : "outvoted or judged against in the debate; kept as a minority position"
          };
        }),
        minorityReports: open.map((d) => ({
          dissentId: d.id,
          raisedBy: d.raisedBy,
          position: d.grounds,
          whyNotAdopted: d.raisedBy.id === "criterion-verifier" ? "not confirmed; the answer was kept as advisory" : "the debate kept another answer"
        }))
      });
      const minorityReport = synthesis.minorityReports;
      const lines = minorityReport.map((m) => `- ${m.raisedBy.id}: ${m.position}`);
      const artifact = `${mergedArtifact}\n\nMinority report (${minorityReport.length} dissenting answer${minorityReport.length === 1 ? "" : "s"} not adopted):\n${lines.join("\n")}`;
      return { outcome: { records, synthesis, minorityReport }, artifact };
    }
  };
}
import { textStart } from "./society-text-cut.js";
