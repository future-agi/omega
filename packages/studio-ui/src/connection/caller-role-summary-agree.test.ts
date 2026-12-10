// The chip's initials skip lowercase particles, the role name and the summary line agree for a caller refused only the operator's
// abilities, and the role and the summary count the same changes. Deterministic unit checks; not browser evidence.
import { STUDIO_CALLER_ABILITIES, type StudioCaller } from "@omega/studio-protocol/client";
import { describe, expect, it } from "vitest";
import { initials } from "./caller-initials.js";
import { roleWords, summaryWords } from "./CallerPopover.js";

const user = (may: NonNullable<StudioCaller["may"]>): StudioCaller => ({ kind: "user", name: "Ada Lovelace", id: "ada", may });

describe("caller role and summary agree", () => {
  it("takes initials from the first and last capitalised whole words of a name the server shortened", () => {
    expect(initials("Maximilian Alexander Wellington-Fairbanks Senior Director of Re…")).toBe("MD");
    expect(initials("Ludwig van Beethoven")).toBe("LB");
    expect(initials("Charles de la Fontaine du Lac")).toBe("CL");
    expect(initials("Ada Lovelace")).toBe("AL");
    expect(initials("maximiliana theodora of great snoring")).toBe("MS");
    expect(initials("key_ci_pipeline", true)).toBe("KP");
  });

  it("says a caller refused only the operator's abilities may do everything this page offers, as its role names the operator's", () => {
    const may = STUDIO_CALLER_ABILITIES.filter((ability) => !["deployment:deploy", "deployment:stop", "source:read", "calls:try", "team:add"].includes(ability));
    expect(roleWords(user(may))).toBe("Editor (deploy and code are operator-only)");
    expect(summaryWords(may, ["Open Deploy and deploy", "Stop the deployment", "Open an agent's code", "Try a call", "Add agents to an entry's team"])).toBe(
      "You can do everything this page offers. Deploying, stopping the deployment, an agent's code, trying a call and adding agents to a team are kept for the server's operator."
    );
    expect(summaryWords(["run"], ["Open an agent's code"])).toBe("You can do everything this page offers except: open an agent's code.");
  });

  it("names a caller allowed only to open an agent's code a Viewer, as the summary counts no change", () => {
    expect(roleWords(user(["source:read"]))).toBe("Viewer");
    expect(summaryWords(["source:read"], ["Run agents or send chat messages"])).toBe("You can look at everything here but not change anything.");
    // A Viewer who may change prices is named a Viewer; the summary names the change.
    expect(roleWords(user(["source:read", "prices:write"]))).toBe("Viewer");
    expect(summaryWords(["source:read", "prices:write"], ["Run agents or send chat messages"])).not.toContain("prices");
  });
});
