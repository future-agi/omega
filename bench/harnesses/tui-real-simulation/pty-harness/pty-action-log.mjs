import { createHash } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  statSync,
} from "node:fs";
import { basename, resolve } from "node:path";

export const PTY_ACTION_PROTOCOL = "omega-pty-action/v1";
export const PTY_ACTION_RECEIPT_KIND = "omega-pty-action-receipt/v1";

const SHA256_RE = /^[a-f0-9]{64}$/u;

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function canonicalValue(value) {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .filter((key) => value[key] !== undefined)
        .sort()
        .map((key) => [key, canonicalValue(value[key])]),
    );
  }
  return value;
}

function canonicalJson(value) {
  return JSON.stringify(canonicalValue(value));
}

export function buildPtyActionEvent(event, sequence, previousHash = "") {
  if (!Number.isSafeInteger(sequence) || sequence < 1) {
    throw new TypeError("PTY action sequence must be a positive integer");
  }
  const body = {
    ...event,
    protocol: PTY_ACTION_PROTOCOL,
    sequence,
    previousHash,
  };
  delete body.eventHash;
  return { ...body, eventHash: sha256(canonicalJson(body)) };
}

export function parsePtyActionLog(value) {
  const events = [];
  const errors = [];
  let previousHash = "";
  for (const [lineIndex, rawLine] of String(value ?? "").split("\n").entries()) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch (error) {
      errors.push(`line ${lineIndex + 1}: invalid JSON (${error instanceof Error ? error.message : String(error)})`);
      continue;
    }
    const expectedSequence = events.length + 1;
    if (event?.protocol !== PTY_ACTION_PROTOCOL) errors.push(`line ${lineIndex + 1}: unexpected protocol`);
    if (event?.sequence !== expectedSequence) errors.push(`line ${lineIndex + 1}: expected sequence ${expectedSequence}`);
    if (event?.previousHash !== previousHash) errors.push(`line ${lineIndex + 1}: previous hash mismatch`);
    const body = { ...event };
    delete body.eventHash;
    const expectedHash = sha256(canonicalJson(body));
    if (event?.eventHash !== expectedHash) errors.push(`line ${lineIndex + 1}: event hash mismatch`);
    events.push(event);
    previousHash = typeof event?.eventHash === "string" ? event.eventHash : "";
  }
  if (events.length === 0) errors.push("PTY action log is empty");
  return {
    ok: errors.length === 0,
    events,
    errors,
    headHash: previousHash,
  };
}

export function inspectPtyActionLog(path) {
  const file = resolve(path);
  if (!existsSync(file)) throw new Error(`PTY action log is missing: ${basename(file)}`);
  const bytes = readFileSync(file);
  const parsed = parsePtyActionLog(bytes.toString("utf8"));
  const finalEvent = parsed.events.at(-1);
  const campaignIds = [...new Set(parsed.events
    .map((event) => event?.campaignId)
    .filter((value) => typeof value === "string" && value.length > 0))];
  const requiredEvents = {
    processSpawned: parsed.events.some((event) => event.type === "process_spawn"),
    inputRecorded: parsed.events.some((event) => event.type === "pty_input"),
    captureFinalized: finalEvent?.type === "capture_finalized",
  };
  return {
    protocol: PTY_ACTION_PROTOCOL,
    ok: parsed.ok && Object.values(requiredEvents).every(Boolean),
    errors: [
      ...parsed.errors,
      ...Object.entries(requiredEvents).filter(([, value]) => !value).map(([key]) => `required event missing: ${key}`),
    ],
    eventCount: parsed.events.length,
    headHash: parsed.headHash,
    bytes: statSync(file).size,
    sha256: sha256(bytes),
    requiredEvents,
    finalEvent,
    campaignId: campaignIds.length === 1 && parsed.events.every((event) => event.campaignId === campaignIds[0])
      ? campaignIds[0]
      : null,
  };
}

export function createPtyActionRecorder(path, options = {}) {
  const file = resolve(path);
  const campaignId = typeof options.campaignId === "string" && options.campaignId.length > 0
    ? options.campaignId
    : undefined;
  const fd = openSync(file, "wx", 0o600);
  let sequence = 0;
  let previousHash = "";
  let closed = false;
  let receipt;

  function append(event) {
    if (closed) return null;
    const record = buildPtyActionEvent({
      ...event,
      ...(campaignId === undefined ? {} : { campaignId }),
    }, ++sequence, previousHash);
    appendFileSync(fd, `${JSON.stringify(record)}\n`, "utf8");
    fsyncSync(fd);
    previousHash = record.eventHash;
    return record;
  }

  return {
    path: file,
    append,
    finalize(capture) {
      if (receipt !== undefined) return receipt;
      append({
        type: "capture_finalized",
        at: new Date().toISOString(),
        capture: {
          rawBytes: capture.rawBytes,
          rawSha256: capture.rawSha256,
          segmentCount: capture.segmentCount,
        },
      });
      closed = true;
      fsyncSync(fd);
      closeSync(fd);
      const inspected = inspectPtyActionLog(file);
      receipt = {
        kind: PTY_ACTION_RECEIPT_KIND,
        protocol: PTY_ACTION_PROTOCOL,
        file: basename(file),
        ok: inspected.ok,
        eventCount: inspected.eventCount,
        headHash: inspected.headHash,
        bytes: inspected.bytes,
        sha256: inspected.sha256,
        captureRawBytes: capture.rawBytes,
        captureRawSha256: capture.rawSha256,
        ...(campaignId === undefined ? {} : { campaignId }),
      };
      return receipt;
    },
  };
}

export function verifyPtyActionReceipt(path, receipt, rawEvidence) {
  try {
    const inspected = inspectPtyActionLog(path);
    const capture = inspected.finalEvent?.capture;
    const receiptValid = receipt?.kind === PTY_ACTION_RECEIPT_KIND &&
      receipt?.protocol === PTY_ACTION_PROTOCOL &&
      receipt?.ok === true &&
      receipt?.eventCount === inspected.eventCount &&
      receipt?.headHash === inspected.headHash &&
      receipt?.bytes === inspected.bytes &&
      receipt?.sha256 === inspected.sha256 &&
      receipt?.captureRawBytes === rawEvidence?.sizeBytes &&
      receipt?.captureRawSha256 === rawEvidence?.sha256;
    const campaignBound = receipt?.campaignId === undefined
      ? inspected.campaignId === null
      : receipt.campaignId === inspected.campaignId;
    const captureBound = capture?.rawBytes === rawEvidence?.sizeBytes &&
      capture?.rawSha256 === rawEvidence?.sha256;
    return {
      kind: PTY_ACTION_RECEIPT_KIND,
      protocol: PTY_ACTION_PROTOCOL,
      ok: inspected.ok && receiptValid && captureBound && campaignBound,
      eventCount: inspected.eventCount,
      headHash: inspected.headHash,
      bytes: inspected.bytes,
      sha256: inspected.sha256,
      captureRawBytes: receipt?.captureRawBytes,
      captureRawSha256: receipt?.captureRawSha256,
      captureBound,
      campaignId: inspected.campaignId,
      campaignBound,
      requiredEvents: inspected.requiredEvents,
      ...(!inspected.ok ? { errors: inspected.errors } : {}),
      ...(!receiptValid ? { receiptError: "PTY action receipt does not match its durable log" } : {}),
      ...(!campaignBound ? { campaignError: "PTY action receipt campaign does not match its durable log" } : {}),
    };
  } catch (error) {
    return {
      kind: PTY_ACTION_RECEIPT_KIND,
      protocol: PTY_ACTION_PROTOCOL,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function actionDataDigest(value) {
  const bytes = Buffer.from(String(value), "utf8");
  return { byteLength: bytes.length, sha256: sha256(bytes) };
}
