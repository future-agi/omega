// @omega/core's omegaUserConfigPath re-states the CLI's home and profile rule (connect/store.ts:
// connectBaseHomeDir, profileHomeDir, profileSlug) so the SDK can read the file `omega mcp add` writes without
// depending on the CLI. Two copies of one rule drift silently; this pins them together, so the SDK and
// `omega chat` / `omega run --mcp config` always read the same config.json for the same environment.
import path from "node:path";
import { omegaUserConfigPath } from "@omega/core";
import { describe, expect, it } from "vitest";
import { userChatConfigPath } from "./chat/config.js";

const HOMES: ReadonlyArray<string | undefined> = [undefined, "", "   ", "/tmp/omega-home", "  /tmp/omega-home  ", "relative/home"];
const PROFILES: ReadonlyArray<string | undefined> = [
  undefined,
  "",
  "  ",
  "default",
  "Default",
  " DEFAULT ",
  "work",
  "Work",
  "  work  ",
  "work_2-b",
  "-work",
  "_work",
  "work space",
  "../escape",
  "w".repeat(64),
  "w".repeat(65)
];

describe("omegaUserConfigPath (core) and userChatConfigPath (CLI) name the same file", () => {
  for (const home of HOMES) {
    for (const profile of PROFILES) {
      it(`OMEGA_HOME=${JSON.stringify(home)} OMEGA_PROFILE=${JSON.stringify(profile)}`, () => {
        const env: NodeJS.ProcessEnv = {
          ...(home !== undefined ? { OMEGA_HOME: home } : {}),
          ...(profile !== undefined ? { OMEGA_PROFILE: profile } : {})
        };
        const cli = userChatConfigPath(env);
        expect(omegaUserConfigPath(env)).toBe(cli);
        expect(path.basename(cli)).toBe("config.json");
      });
    }
  }
});
