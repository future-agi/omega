// The command that prints a link with the key of OMEGA_STUDIO_TOKEN, as the shell of each platform reads a variable: in
// PowerShell `$OMEGA_STUDIO_TOKEN` is a variable of the shell itself and empty, so the link would end in "#t=".
import { afterEach, describe, expect, it } from "vitest";
import { keyVariableLine } from "./dev-human-print.js";
import { keylessLinkLines } from "./dev-print.js";

const URL_ = "http://127.0.0.1:4191";
const own = Object.getOwnPropertyDescriptor(process, "platform")!;
const on = (platform: NodeJS.Platform) =>
  Object.defineProperty(process, "platform", { ...own, value: platform });
afterEach(() => {
  Object.defineProperty(process, "platform", own);
});

describe("the command for a link with the key of the variable", () => {
  it.each([
    ["win32", "$env:OMEGA_STUDIO_TOKEN"],
    ["linux", "$OMEGA_STUDIO_TOKEN"],
    ["darwin", "$OMEGA_STUDIO_TOKEN"],
  ] as const)("on %s reads %s, at a terminal and in a listing", (platform, variable) => {
    on(platform);
    const command = `echo "${URL_}/#t=${variable}"`;
    expect(keyVariableLine(URL_)).toMatch(/^Key: the value of OMEGA_STUDIO_TOKEN /);
    expect(keyVariableLine(URL_).endsWith(command)).toBe(true);
    expect(keylessLinkLines(URL_, "environment").at(-1)!.endsWith(command)).toBe(true);
    // The key file is read by the same command everywhere.
    expect(keylessLinkLines(URL_, "kept").at(-1)).toContain("#t=$(cat .omega/studio.key)");
  });
});
