// The run log: one value-free row per step (its outcome as short key=value facts, not a remembered value
// or the token), written after every step so a crash still leaves the steps that ran.
//
// A row's status is "ok", "failed", or "needs-composed-head": the step ran and showed what this head does,
// but a feature the journey names (listed in the row's `needs`) is on another line, so the step waits for the
// composed head. That status does not fail the run; "failed" does.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

export class JourneyLog {
  constructor(file, meta) {
    this.file = file;
    this.doc = { schema: "omega-memory-journey-log/v1", ...meta, steps: [], ok: false };
    this.write();
  }

  record(step, title, ok, outcome, detail, needs = []) {
    const row = { step, title, status: !ok ? "failed" : needs.length ? "needs-composed-head" : "ok", outcome };
    if (needs.length) row.needs = needs;
    if (detail) row.detail = detail;
    this.doc.steps.push(row);
    this.write();
    return row;
  }

  finish(extra = {}) {
    Object.assign(this.doc, extra);
    this.doc.ok = this.doc.steps.length > 0 && this.doc.steps.every((row) => row.status !== "failed");
    this.doc.needsComposedHead = this.doc.steps.filter((row) => row.status === "needs-composed-head").map((row) => row.step);
    this.write();
    return this.doc.ok;
  }

  write() {
    if (!this.file) return;
    mkdirSync(path.dirname(path.resolve(this.file)), { recursive: true });
    writeFileSync(this.file, `${JSON.stringify(this.doc, null, 2)}\n`, { mode: 0o644 });
  }
}
