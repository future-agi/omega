import { existsSync, mkdirSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import {
  renderExactPtyTimelineWithXterm,
  verifyXtermTimelineArtifact,
  writeXtermTimelineArtifact,
} from "./xterm-timeline.mjs";

export const EXACT_TIMELINE_EVIDENCE_KIND = "omega-exact-terminal-timeline-evidence/v1";

export function bindExactTimelineEvidence(evidence, exactScreen, inputActions) {
  const captureBound = evidence?.captureRawBytes === exactScreen?.capture?.rawBytes &&
    evidence?.captureRawSha256 === exactScreen?.capture?.rawSha256;
  const actionsBound = evidence?.actionHeadHash === inputActions?.headHash &&
    evidence?.actionSha256 === inputActions?.sha256;
  const finalScreenBound = evidence?.finalViewportSha256 === exactScreen?.viewportSha256;
  return {
    ...evidence,
    captureBound,
    actionsBound,
    finalScreenBound,
    ok: evidence?.ok === true && captureBound && actionsBound && finalScreenBound,
    ...(!captureBound ? { captureBindingError: "xterm timeline does not match exact PTY evidence" } : {}),
    ...(!actionsBound ? { actionBindingError: "xterm timeline does not match PTY action evidence" } : {}),
    ...(!finalScreenBound ? { screenBindingError: "xterm timeline final frame does not match exact terminal screen" } : {}),
  };
}

function pathWithin(root, candidate) {
  const child = relative(root, candidate);
  return child === "" || (child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child));
}

function artifactReference(path, relativeTo) {
  if (relativeTo === undefined) return basename(path);
  const root = resolve(relativeTo);
  return pathWithin(root, path) ? relative(root, path) : basename(path);
}

export async function collectExactTimelineEvidence(rawPath, actionPath, options = {}) {
  const raw = resolve(rawPath);
  const actions = resolve(actionPath);
  const artifactPath = resolve(options.outPath ?? `${raw}.xterm-timeline.json.gz`);
  const artifact = artifactReference(artifactPath, options.relativeTo);
  if (!existsSync(raw)) {
    return { kind: EXACT_TIMELINE_EVIDENCE_KIND, artifact, ok: false, error: "raw capture missing" };
  }
  if (!existsSync(actions)) {
    return { kind: EXACT_TIMELINE_EVIDENCE_KIND, artifact, ok: false, error: "PTY action log missing" };
  }
  try {
    mkdirSync(dirname(artifactPath), { recursive: true });
    const timeline = await renderExactPtyTimelineWithXterm(raw, actions, {
      columns: options.columns,
      rows: options.rows,
      scrollback: options.scrollback,
    });
    const receipt = writeXtermTimelineArtifact(artifactPath, timeline);
    const verified = verifyXtermTimelineArtifact(
      artifactPath,
      receipt,
      { sizeBytes: timeline.capture.rawBytes, sha256: timeline.capture.rawSha256 },
      { headHash: timeline.actions.headHash, sha256: timeline.actions.sha256 },
    );
    return {
      kind: EXACT_TIMELINE_EVIDENCE_KIND,
      artifact,
      receipt,
      protocol: receipt.protocol,
      frameCount: receipt.frameCount,
      changedFrameCount: receipt.changedFrameCount,
      frameHeadHash: receipt.frameHeadHash,
      finalViewportSha256: receipt.finalViewportSha256,
      captureRawBytes: receipt.captureRawBytes,
      captureRawSha256: receipt.captureRawSha256,
      actionHeadHash: receipt.actionHeadHash,
      actionSha256: receipt.actionSha256,
      bytes: receipt.bytes,
      sha256: receipt.sha256,
      health: timeline.health,
      artifactVerified: verified.ok === true,
      ok: timeline.ok === true && receipt.ok === true && verified.ok === true,
    };
  } catch (error) {
    return {
      kind: EXACT_TIMELINE_EVIDENCE_KIND,
      artifact,
      ok: false,
      error: (error instanceof Error ? error.message : String(error))
        .replaceAll(raw, basename(raw))
        .replaceAll(actions, basename(actions))
        .replaceAll(artifactPath, basename(artifactPath))
        .slice(-500),
    };
  }
}
