import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  inspectExactPtyCapture,
  iterateExactPtyCapture,
} from "./pty-capture-parser.mjs";
import { inspectPtyActionLog, parsePtyActionLog } from "./pty-action-log.mjs";
import {
  createXtermScreenSession,
  snapshotXtermScreenSession,
  writeXtermScreenSession,
} from "./xterm-screen.mjs";

export const XTERM_TIMELINE_PROTOCOL = "omega-pty-xterm-timeline/v1";
export const XTERM_TIMELINE_RECEIPT_KIND = "omega-pty-xterm-timeline-receipt/v1";

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function canonicalValue(value) {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value).sort().map((key) => [key, canonicalValue(value[key])]),
    );
  }
  return value;
}

function canonicalJson(value) {
  return JSON.stringify(canonicalValue(value));
}

function safeActionTrigger(event) {
  const trigger = {
    sequence: event.sequence,
    type: event.type,
    at: event.at,
    eventHash: event.eventHash,
  };
  for (const key of ["step", "phase", "mode", "key", "turn", "attempt", "byteLength", "status", "ok"]) {
    if (event[key] !== undefined) trigger[key] = event[key];
  }
  if (typeof event.sha256 === "string") trigger.dataSha256 = event.sha256;
  if (event.type === "pty_input" && typeof event.dataBase64 === "string") {
    trigger.dataSha256 = sha256(Buffer.from(event.dataBase64, "base64"));
  }
  return trigger;
}

function actionPoints(events, rawBytes) {
  const byOffset = new Map();
  for (const event of events) {
    if (event.rawByteOffset === undefined) continue;
    if (!Number.isSafeInteger(event.rawByteOffset) || event.rawByteOffset < 0 || event.rawByteOffset > rawBytes) {
      throw new Error(`PTY action ${event.sequence} has an invalid raw byte offset`);
    }
    const triggers = byOffset.get(event.rawByteOffset) ?? [];
    triggers.push(safeActionTrigger(event));
    byOffset.set(event.rawByteOffset, triggers);
  }
  const startTriggers = byOffset.get(0) ?? [];
  startTriggers.unshift({ type: "exact_capture_start" });
  byOffset.set(0, startTriggers);
  const finalTriggers = byOffset.get(rawBytes) ?? [];
  finalTriggers.push({ type: "exact_capture_end" });
  byOffset.set(rawBytes, finalTriggers);
  return [...byOffset.entries()]
    .map(([rawByteOffset, triggers]) => ({ rawByteOffset, triggers }))
    .sort((left, right) => left.rawByteOffset - right.rawByteOffset);
}

function changedRows(previous, next) {
  if (previous === undefined) {
    return next.map((row, index) => ({ index, ...row }));
  }
  const changes = [];
  for (let index = 0; index < next.length; index += 1) {
    const before = previous[index];
    const after = next[index];
    if (before?.text !== after?.text || before?.wrapped !== after?.wrapped) {
      changes.push({ index, ...after });
    }
  }
  return changes;
}

function appendFrame(frames, point, snapshot, previousViewport) {
  const frameBody = {
    index: frames.length,
    rawByteOffset: point.rawByteOffset,
    triggers: point.triggers,
    activeBuffer: snapshot.activeBuffer,
    cursor: snapshot.cursor,
    ...(snapshot.cursorCell !== undefined ? { cursorCell: snapshot.cursorCell } : {}),
    viewportSha256: snapshot.viewportSha256,
    content: snapshot.content,
    styles: snapshot.styles,
    changedRows: changedRows(previousViewport, snapshot.viewport),
    previousFrameHash: frames.at(-1)?.frameHash ?? "",
  };
  frames.push({ ...frameBody, frameHash: sha256(canonicalJson(frameBody)) });
  return snapshot.viewport;
}

export async function renderExactPtyTimelineWithXterm(rawCapturePath, actionLogPath, options = {}) {
  const rawPath = resolve(rawCapturePath);
  const actionsPath = resolve(actionLogPath);
  const capture = inspectExactPtyCapture(rawPath);
  if (capture.state !== "complete" || capture.exact !== true) {
    throw new Error("Exact xterm timeline requires a finalized exact PTY capture");
  }
  const actionBytes = readFileSync(actionsPath);
  const parsedActions = parsePtyActionLog(actionBytes.toString("utf8"));
  const inspectedActions = inspectPtyActionLog(actionsPath);
  if (!parsedActions.ok || !inspectedActions.ok) {
    throw new Error(`Exact xterm timeline requires a valid PTY action log: ${parsedActions.errors.join("; ")}`);
  }
  const actionCapture = inspectedActions.finalEvent?.capture;
  if (
    actionCapture?.rawBytes !== capture.rawBytes ||
    actionCapture?.rawSha256 !== capture.rawSha256
  ) {
    throw new Error("PTY action log is not bound to the exact capture used for the xterm timeline");
  }

  const points = actionPoints(parsedActions.events, capture.rawBytes);
  const session = createXtermScreenSession(options);
  const decoder = new StringDecoder("utf8");
  const frames = [];
  let previousViewport;
  let consumed = 0;
  let pointIndex = 0;

  const snapshotPoint = (point) => {
    const snapshot = snapshotXtermScreenSession(session, { includeRetained: false });
    previousViewport = appendFrame(frames, point, snapshot, previousViewport);
  };

  try {
    while (points[pointIndex]?.rawByteOffset === 0 && capture.rawBytes !== 0) {
      snapshotPoint(points[pointIndex]);
      pointIndex += 1;
    }
    for (const chunk of iterateExactPtyCapture(rawPath)) {
      let chunkOffset = 0;
      while (
        pointIndex < points.length &&
        points[pointIndex].rawByteOffset < capture.rawBytes &&
        points[pointIndex].rawByteOffset <= consumed + (chunk.length - chunkOffset)
      ) {
        const point = points[pointIndex];
        const bytesToPoint = point.rawByteOffset - consumed;
        if (bytesToPoint > 0) {
          await writeXtermScreenSession(
            session,
            decoder.write(chunk.subarray(chunkOffset, chunkOffset + bytesToPoint)),
          );
          chunkOffset += bytesToPoint;
          consumed += bytesToPoint;
        }
        snapshotPoint(point);
        pointIndex += 1;
      }
      if (chunkOffset < chunk.length) {
        const remainder = chunk.subarray(chunkOffset);
        await writeXtermScreenSession(session, decoder.write(remainder));
        consumed += remainder.length;
      }
    }
    await writeXtermScreenSession(session, decoder.end());
    await writeXtermScreenSession(session, "");
    while (pointIndex < points.length) {
      const point = points[pointIndex];
      if (point.rawByteOffset !== capture.rawBytes) {
        throw new Error(`PTY timeline did not reach action offset ${point.rawByteOffset}`);
      }
      snapshotPoint(point);
      pointIndex += 1;
    }

    const reconstruction = reconstructXtermTimelineFrame({ frames, rows: session.rows }, frames.length - 1);
    const finalFrame = frames.at(-1);
    const health = {
      exactCaptureFinalized: true,
      actionLogValid: true,
      actionCaptureBound: true,
      offsetsComplete: consumed === capture.rawBytes && pointIndex === points.length,
      framesPresent: frames.length > 0,
      finalViewportReconstructs: reconstruction.viewportSha256 === finalFrame?.viewportSha256,
      finalNormalBufferRestored: finalFrame?.activeBuffer === "normal",
    };
    return {
      protocol: XTERM_TIMELINE_PROTOCOL,
      rawFile: basename(rawPath),
      actionFile: basename(actionsPath),
      columns: session.columns,
      rows: session.rows,
      unicodeVersion: session.terminal.unicode.activeVersion,
      frames,
      frameHeadHash: finalFrame?.frameHash ?? "",
      health,
      ok: Object.values(health).every(Boolean),
      capture: {
        rawBytes: capture.rawBytes,
        rawSha256: capture.rawSha256,
        segmentCount: capture.segmentCount,
      },
      actions: {
        eventCount: inspectedActions.eventCount,
        headHash: inspectedActions.headHash,
        bytes: inspectedActions.bytes,
        sha256: inspectedActions.sha256,
      },
    };
  } finally {
    session.terminal.dispose();
  }
}

export function reconstructXtermTimelineFrame(timeline, frameIndex) {
  if (!Number.isSafeInteger(frameIndex) || frameIndex < 0 || frameIndex >= timeline.frames.length) {
    throw new RangeError("xterm timeline frame index is outside the timeline");
  }
  const viewport = Array.from({ length: timeline.rows }, () => ({ text: "", wrapped: false }));
  let previousFrameHash = "";
  for (let index = 0; index <= frameIndex; index += 1) {
    const frame = timeline.frames[index];
    const body = { ...frame };
    delete body.frameHash;
    if (frame.previousFrameHash !== previousFrameHash || sha256(canonicalJson(body)) !== frame.frameHash) {
      throw new Error(`xterm timeline frame ${index} failed its hash-chain check`);
    }
    for (const row of frame.changedRows) {
      if (!Number.isSafeInteger(row.index) || row.index < 0 || row.index >= viewport.length) {
        throw new Error(`xterm timeline frame ${index} has an invalid row delta`);
      }
      viewport[row.index] = { text: row.text, wrapped: row.wrapped === true };
    }
    const viewportSha256 = sha256(JSON.stringify(viewport));
    if (viewportSha256 !== frame.viewportSha256) {
      throw new Error(`xterm timeline frame ${index} does not reconstruct its viewport hash`);
    }
    previousFrameHash = frame.frameHash;
  }
  return { viewport, viewportSha256: timeline.frames[frameIndex].viewportSha256 };
}

export function writeXtermTimelineArtifact(path, timeline) {
  const file = resolve(path);
  const json = Buffer.from(`${JSON.stringify(timeline)}\n`, "utf8");
  const bytes = file.endsWith(".gz") ? gzipSync(json, { level: 9 }) : json;
  writeFileSync(file, bytes, { mode: 0o600 });
  return {
    kind: XTERM_TIMELINE_RECEIPT_KIND,
    protocol: XTERM_TIMELINE_PROTOCOL,
    file: basename(file),
    ok: timeline.ok === true,
    frameCount: timeline.frames.length,
    changedFrameCount: timeline.frames.filter((frame) => frame.changedRows.length > 0).length,
    frameHeadHash: timeline.frameHeadHash,
    finalViewportSha256: timeline.frames.at(-1)?.viewportSha256,
    captureRawBytes: timeline.capture.rawBytes,
    captureRawSha256: timeline.capture.rawSha256,
    actionHeadHash: timeline.actions.headHash,
    actionSha256: timeline.actions.sha256,
    bytes: bytes.length,
    sha256: sha256(bytes),
  };
}

export function readXtermTimelineArtifact(path) {
  const file = resolve(path);
  const bytes = readFileSync(file);
  const json = file.endsWith(".gz") ? gunzipSync(bytes) : bytes;
  return JSON.parse(json.toString("utf8"));
}

export function verifyXtermTimelineArtifact(path, receipt, rawEvidence, actionEvidence) {
  try {
    const file = resolve(path);
    const bytes = readFileSync(file);
    const timeline = readXtermTimelineArtifact(file);
    const finalFrame = timeline.frames?.at?.(-1);
    const reconstructed = reconstructXtermTimelineFrame(timeline, timeline.frames.length - 1);
    const receiptMatches = receipt?.kind === XTERM_TIMELINE_RECEIPT_KIND &&
      receipt?.protocol === XTERM_TIMELINE_PROTOCOL &&
      receipt?.ok === true &&
      receipt?.frameCount === timeline.frames.length &&
      receipt?.changedFrameCount === timeline.frames.filter((frame) => frame.changedRows.length > 0).length &&
      receipt?.frameHeadHash === timeline.frameHeadHash &&
      receipt?.finalViewportSha256 === finalFrame?.viewportSha256 &&
      receipt?.captureRawBytes === timeline.capture?.rawBytes &&
      receipt?.captureRawSha256 === timeline.capture?.rawSha256 &&
      receipt?.actionHeadHash === timeline.actions?.headHash &&
      receipt?.actionSha256 === timeline.actions?.sha256 &&
      receipt?.bytes === bytes.length &&
      receipt?.sha256 === sha256(bytes);
    const rawBound = timeline.capture?.rawBytes === rawEvidence?.sizeBytes &&
      timeline.capture?.rawSha256 === rawEvidence?.sha256;
    const actionsBound = timeline.actions?.headHash === actionEvidence?.headHash &&
      timeline.actions?.sha256 === actionEvidence?.sha256;
    const healthOk = timeline.health !== null &&
      typeof timeline.health === "object" &&
      Object.values(timeline.health).every((value) => value === true);
    const ok = timeline.protocol === XTERM_TIMELINE_PROTOCOL &&
      timeline.ok === true &&
      receiptMatches &&
      rawBound &&
      actionsBound &&
      healthOk &&
      reconstructed.viewportSha256 === finalFrame?.viewportSha256 &&
      timeline.frameHeadHash === finalFrame?.frameHash;
    return {
      kind: XTERM_TIMELINE_RECEIPT_KIND,
      protocol: XTERM_TIMELINE_PROTOCOL,
      ok,
      frameCount: timeline.frames.length,
      changedFrameCount: timeline.frames.filter((frame) => frame.changedRows.length > 0).length,
      frameHeadHash: timeline.frameHeadHash,
      finalViewportSha256: finalFrame?.viewportSha256,
      captureRawBytes: timeline.capture?.rawBytes,
      captureRawSha256: timeline.capture?.rawSha256,
      actionHeadHash: timeline.actions?.headHash,
      actionSha256: timeline.actions?.sha256,
      bytes: bytes.length,
      sha256: sha256(bytes),
      rawBound,
      actionsBound,
      health: timeline.health,
      ...(!receiptMatches ? { receiptError: "xterm timeline receipt does not match its artifact" } : {}),
    };
  } catch (error) {
    return {
      kind: XTERM_TIMELINE_RECEIPT_KIND,
      protocol: XTERM_TIMELINE_PROTOCOL,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
