// vitest setup file for the pollution sweep (scripts/pollution-sweep.mjs), listed by packages/memory and packages/core's
// vitest.pollution.config.ts. It installs nothing unless OMEGA_POLLUTION_MODE is set; without it (the sweep's clean
// run) it only checks, after every test and the file, that Object.prototype is as it was when this file loaded.
//
//   OMEGA_POLLUTION_MODE    value | value-enumerable | accessor | getter | toJSON
//                           (value-enumerable: an enumerable data property, as a JSON __proto__ merge creates)
//   OMEGA_POLLUTION_FIELDS  comma-separated field names (default: DEFAULT_POLLUTION_FIELDS)
//   OMEGA_POLLUTION_TRACE   a directory: accessor, getter and value-enumerable reads are appended there as JSON lines, one
//                           file per worker (value-enumerable then installs a traced enumerable accessor with data semantics)
//   OMEGA_POLLUTION_VALUES  a JSON object of field -> polluted value (the sweep's --values)
//
// The pollution is in place for each test, from before its beforeEach hooks to after its afterEach hooks, and is taken
// out after every test, also a failed or timed-out one. Concurrent tests share one installation. After each test and
// after the file, Object.prototype must be exactly as it was when this file loaded, or the hook fails; before failing,
// it puts Object.prototype back (full descriptors), so a stray pollution a test made itself fails that test only and
// never the tests after it.

import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { threadId } from "node:worker_threads";
import { afterAll, afterEach, beforeEach } from "vitest";
import {
  DEFAULT_POLLUTION_FIELDS,
  POLLUTION_MODES,
  assertObjectPrototypeClean,
  installPollution,
  objectPrototypeDescriptors,
  objectPrototypeSnapshot,
  restoreAllPollution,
  restoreObjectPrototype
} from "./pollution-harness.mjs";

const mode = process.env.OMEGA_POLLUTION_MODE;
const SETUP_MODES = [...POLLUTION_MODES, "value-enumerable"];
const snapshot = objectPrototypeSnapshot();
const descriptors = objectPrototypeDescriptors();

/** Fails when Object.prototype is not as this file found it, after putting it back so later tests start clean. */
function containStrayPollution() {
  try {
    assertObjectPrototypeClean(snapshot);
  } catch (error) {
    const stuck = restoreObjectPrototype(descriptors);
    if (stuck.length > 0) error.message += ` (could not restore: ${stuck.join(", ")})`;
    throw error;
  }
}

if (mode === undefined || mode === "") {
  afterEach(containStrayPollution);
  afterAll(containStrayPollution);
} else {
  if (!SETUP_MODES.includes(mode)) {
    throw new Error(`OMEGA_POLLUTION_MODE must be one of ${SETUP_MODES.join(", ")}; got ${JSON.stringify(mode)}`);
  }
  const fields = (process.env.OMEGA_POLLUTION_FIELDS ?? "").split(",").map((field) => field.trim()).filter((field) => field !== "");
  const traceDir = process.env.OMEGA_POLLUTION_TRACE;
  const values = process.env.OMEGA_POLLUTION_VALUES === undefined || process.env.OMEGA_POLLUTION_VALUES === ""
    ? undefined : Object.assign(Object.create(null), JSON.parse(process.env.OMEGA_POLLUTION_VALUES));
  const traceFile = traceDir === undefined || traceDir === "" ? undefined : join(traceDir, `reads-${mode}-${process.pid}-${threadId}.jsonl`);
  if (traceFile !== undefined) mkdirSync(traceDir, { recursive: true });
  let restore;
  let running = 0;
  let current = "";
  const seen = new Set();
  const onRead = traceFile === undefined ? undefined : (read) => {
    const key = `${current}\u0000${read.field}\u0000${read.site}`;
    if (seen.has(key)) return;
    seen.add(key);
    try {
      appendFileSync(traceFile, `${JSON.stringify({ test: current, field: read.field, site: read.site })}\n`);
    } catch {
      // A trace is evidence, not a result: a failed append must not change the test's outcome.
    }
  };

  beforeEach((context) => {
    running += 1;
    if (running > 1) return;
    current = `${context.task.file?.name ?? ""} > ${context.task.name}`;
    restore = installPollution({
      mode: mode === "value-enumerable" ? "value" : mode,
      ...(mode === "value-enumerable" ? { enumerable: true, ...(onRead === undefined ? {} : { traced: true }) } : {}),
      ...(values === undefined ? {} : { values }),
      fields: fields.length > 0 ? fields : DEFAULT_POLLUTION_FIELDS,
      ...(onRead === undefined ? {} : { onRead })
    });
  });

  afterEach(() => {
    running -= 1;
    if (running > 0) return;
    try {
      restore?.();
    } finally {
      restore = undefined;
      restoreAllPollution();
    }
    containStrayPollution();
  });

  afterAll(() => {
    restoreAllPollution();
    containStrayPollution();
  });
}
