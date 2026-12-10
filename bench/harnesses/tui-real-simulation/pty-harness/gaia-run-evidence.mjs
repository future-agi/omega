import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";

import { inspectExactPtyCapture } from "./pty-capture-parser.mjs";
import { verifyPtyActionReceipt } from "./pty-action-log.mjs";
import {
  readXtermTimelineArtifact,
  verifyXtermTimelineArtifact,
} from "./xterm-timeline.mjs";
import { extractGaiaFinalAnswer } from "./gaia-evaluator.mjs";

const RUNTIME_ROUTE_KIND = "omega-tui-runtime-route-witness/v1";

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function pathWithin(root, candidate) {
  const child = relative(root, candidate);
  return child.length > 0 && child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

function artifactRoot(resultPath) {
  const resultDirectory = realpathSync(dirname(resolve(resultPath)));
  return basename(resultDirectory) === ".private"
    ? realpathSync(dirname(resultDirectory))
    : resultDirectory;
}

function boundArtifactPath(root, reference) {
  if (typeof reference !== "string" || reference.length === 0 || isAbsolute(reference)) return undefined;
  const unresolved = resolve(root, reference);
  if (!pathWithin(root, unresolved)) return undefined;
  const canonical = realpathSync(unresolved);
  return pathWithin(root, canonical) ? canonical : undefined;
}

function normalizedVisible(value) {
  return String(value ?? "").replace(/\s+/gu, " ").trim().toLowerCase();
}

function gaiaFinalAnswerBound(timeline, rawAnswer) {
  const claimedFinalAnswer = normalizedVisible(extractGaiaFinalAnswer(rawAnswer).answer);
  if (claimedFinalAnswer.length === 0 || !Array.isArray(timeline?.frames) || !Number.isSafeInteger(timeline?.rows)) {
    return false;
  }
  const viewport = Array.from({ length: timeline.rows }, () => ({ text: "", wrapped: false }));
  for (const frame of timeline.frames) {
    if (!Array.isArray(frame?.changedRows)) return false;
    for (const row of frame.changedRows) {
      if (!Number.isSafeInteger(row?.index) || row.index < 0 || row.index >= viewport.length) return false;
      viewport[row.index] = { text: String(row.text ?? ""), wrapped: row.wrapped === true };
    }
  }
  // Bind to the LAST marker still present in the completed terminal viewport. Earlier markers are
  // superseded drafts and cannot be selected into a mosaic result after the run.
  let finalVisibleAnswer;
  for (const { text } of viewport) {
    const marker = /final\s*answer\s*:\s*(.*)$/iu.exec(String(text));
    if (marker !== null && marker[1].trim().length > 0) finalVisibleAnswer = normalizedVisible(marker[1]);
  }
  return finalVisibleAnswer !== undefined && finalVisibleAnswer === claimedFinalAnswer;
}

/** Verify the owner-only artifact chain and the exact answer token visible in that chain. */
export function verifyGaiaOwnerRunEvidence(row, resultPath, expectedCampaignId) {
  try {
    const root = artifactRoot(resultPath);
    const rawReceipt = row?.campaign?.raw_pty;
    const rawPath = boundArtifactPath(root, rawReceipt?.path);
    if (rawPath === undefined) throw new Error("raw-pty-path-unbound");
    const inspectedRaw = inspectExactPtyCapture(rawPath);
    const raw = {
      sizeBytes: inspectedRaw.rawBytes,
      sha256: inspectedRaw.rawSha256,
      format: inspectedRaw.format,
    };
    if (
      inspectedRaw.state !== "complete" ||
      inspectedRaw.exact !== true ||
      rawReceipt?.sizeBytes !== raw.sizeBytes ||
      rawReceipt?.sha256 !== raw.sha256 ||
      (rawReceipt?.format !== undefined && rawReceipt.format !== raw.format)
    ) {
      throw new Error("raw-pty-receipt-invalid");
    }

    const actionReceipt = row?.campaign?.raw_actions;
    const actionPath = boundArtifactPath(root, actionReceipt?.path);
    if (actionPath === undefined || actionPath !== realpathSync(`${rawPath}.actions.jsonl`)) {
      throw new Error("action-path-unbound");
    }
    const actions = verifyPtyActionReceipt(actionPath, actionReceipt, raw);
    if (actions.ok !== true || actions.campaignId !== expectedCampaignId) {
      throw new Error("action-receipt-or-campaign-invalid");
    }

    const timelineReceipt = row?.campaign?.raw_timeline;
    const timelinePath = boundArtifactPath(root, timelineReceipt?.artifact);
    if (timelinePath === undefined || timelinePath !== realpathSync(`${rawPath}.xterm-timeline.json.gz`)) {
      throw new Error("timeline-path-unbound");
    }
    const timelineEvidence = verifyXtermTimelineArtifact(
      timelinePath,
      timelineReceipt?.receipt,
      raw,
      actions,
    );
    if (timelineEvidence.ok !== true) throw new Error("timeline-receipt-invalid");
    const timeline = readXtermTimelineArtifact(timelinePath);
    const answerBound = gaiaFinalAnswerBound(timeline, row?.answer);
    if (!answerBound) throw new Error("final-answer-not-bound-to-completed-terminal-state");

    return {
      ok: true,
      campaignId: actions.campaignId,
      rawSha256: raw.sha256,
      actionSha256: actions.sha256,
      timelineSha256: timelineEvidence.sha256,
      answerBound,
    };
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

export function verifyGaiaRuntimeRouteEvidence(row, resultPath, expected) {
  try {
    const root = artifactRoot(resultPath);
    const receipt = row?.campaign?.runtime_route;
    const path = boundArtifactPath(root, receipt?.artifact);
    if (path === undefined) throw new Error("runtime-route-path-unbound");
    const bytes = readFileSync(path);
    const parsed = JSON.parse(bytes.toString("utf8"));
    const route = parsed?.route;
    const valid = receipt?.kind === RUNTIME_ROUTE_KIND
      && receipt?.valid === true
      && receipt?.sha256 === sha256(bytes)
      && parsed?.kind === RUNTIME_ROUTE_KIND
      && parsed?.phase === "pre-provider"
      && parsed?.source === "live-controller-constructed-route"
      && parsed?.campaignId === expected.campaignId
      && receipt?.campaignId === expected.campaignId
      && route?.backend === expected.backend
      && route?.model === expected.model
      && route?.reasoningEffort === expected.effort
      && receipt?.backend === route.backend
      && receipt?.provider === route.provider
      && receipt?.providerId === route.providerId
      && receipt?.model === route.model
      && receipt?.effort === route.reasoningEffort
      && receipt?.providerSource === route.providerSource
      && receipt?.authMode === route.authMode;
    if (!valid) throw new Error("runtime-route-receipt-invalid");
    return { ok: true, sha256: receipt.sha256 };
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}
