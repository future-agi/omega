import { randomUUID } from "node:crypto";
import { validateSessionId } from "./session-run.js";
import type { OmegaAgentPersistence } from "./types.js";

/** A handle owns one default conversation. Storage is opened by the existing claimed-session path. */
export function sessionDefault(value: OmegaAgentPersistence | undefined): {
  readonly persistence: OmegaAgentPersistence;
  readonly sessionId: string | undefined;
  select(sessionId: string | undefined): string | undefined;
} {
  if (value !== undefined && value !== "local" && value !== "ephemeral") throw new Error('persistence must be "local" or "ephemeral"');
  const persistence = value ?? "local";
  const sessionId = persistence === "local" ? randomUUID() : undefined;
  return Object.freeze({ persistence, sessionId, select(id: string | undefined) {
    if (persistence === "ephemeral" && id !== undefined) throw new Error("ephemeral persistence cannot use sessionId; create a local handle to continue a session");
    return id === undefined ? sessionId : validateSessionId(id);
  } });
}
