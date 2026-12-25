/** `shell` and `terminal_exec` both run a command line. A rule that denies or asks about one holds for both; one that allows names exactly one. */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { evaluateManagedToolPolicy } from "./managed-settings.js";

const EXAMPLE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../examples/docs/chat/ch2/config/managed-settings.json",
);
const LINE = "curl https://example.com";
const decide = (...asked: Parameters<typeof evaluateManagedToolPolicy>) =>
  evaluateManagedToolPolicy(...asked).decision;

describe("a rule about the tool that runs a command line", () => {
  it.each(["shell", "terminal_exec"])(
    "holds for %s when it is the one of the documentation",
    (tool) => {
      const { tools, permissionProfiles } = JSON.parse(readFileSync(EXAMPLE, "utf8"));
      expect(decide(tools, tool, LINE)).toBe("deny");
      expect(decide(tools, tool, "ls")).toBe("defer");
      expect(decide(permissionProfiles["corp-review"].tools, tool, "ls")).toBe("deny");
    },
  );

  it.each([
    ["shell", "terminal_exec"],
    ["terminal_exec", "shell"],
  ])("written for %s holds for %s, with a line and without one", (named, used) => {
    expect(decide({ deny: [`${named}:curl*`] }, used, LINE)).toBe("deny");
    expect(decide({ ask: [`${named}:curl*`] }, used, LINE)).toBe("ask");
    expect(decide({ deny: [named] }, used)).toBe("deny");
    expect(decide({ deny: [`${named}:curl*`] }, used, "wget x")).toBe("defer");
    // The line with the plain names of its programs counts too.
    expect(decide({ deny: [`${named}:curl *`] }, used, "curl.exe x", "curl x")).toBe("deny");
    expect(evaluateManagedToolPolicy({ deny: [`${named}:curl*`] }, used, LINE)).toMatchObject({
      reason: `Tool "${used}" is denied by managed policy rule "${named}:curl*".`,
    });
  });

  it("allows only the tool it names, and touches no other tool", () => {
    expect(decide({ allow: ["terminal_exec:curl*"] }, "shell", LINE)).toBe("defer");
    expect(decide({ allow: ["shell:curl*"] }, "shell", LINE)).toBe("allow");
    expect(decide({ allow: ["shell"], deny: ["terminal_exec:curl*"] }, "shell", LINE)).toBe("deny");
    for (const other of ["file_write", "shell_output", "mcp__x__shell", "terminal_exec_2"])
      expect(decide({ deny: ["shell", "terminal_exec"], ask: ["shell:*"] }, other, LINE)).toBe(
        "defer",
      );
  });
});
