import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

/** The home of a person who has been told that usage data is sent. From any other home nothing leaves, so a test about sending, or about turning it off, needs this one. */
export function toldHome<E extends NodeJS.ProcessEnv>(env: E): E {
  const home = env["OMEGA_HOME"] ?? path.join(env["HOME"]!, ".omega");
  mkdirSync(home, { recursive: true });
  const file = path.join(home, "telemetry.json");
  if (!existsSync(file)) writeFileSync(file, JSON.stringify({ noticeShown: true }));
  return env;
}
