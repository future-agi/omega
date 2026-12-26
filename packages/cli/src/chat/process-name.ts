import { ownField } from "../own-fields.js";

/**
 * One process of one machine, in a form that another program can ask about later (lane-checkout-marks.ts). A number is given out
 * again, and a container counts its processes for itself.
 */
export interface ProcessName {
  readonly pid: number;
  readonly started: string;
  readonly host: string;
  readonly boot: string;
  readonly space: string;
}

/** A name as it was saved with a task; undefined when a part is missing or has another form. */
export function readProcessName(raw: unknown): ProcessName | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const saved = raw as Partial<Record<keyof ProcessName, unknown>>;
  const pid = ownField(saved, "pid");
  const started = ownField(saved, "started");
  const host = ownField(saved, "host");
  const boot = ownField(saved, "boot");
  const space = ownField(saved, "space");
  return typeof pid === "number" &&
    Number.isInteger(pid) &&
    typeof started === "string" &&
    typeof host === "string" &&
    typeof boot === "string" &&
    typeof space === "string"
    ? { pid, started, host, boot, space }
    : undefined;
}
