import { describe, expect, it } from "vitest";

import { describeComputerAction, describeComputerActionInFull } from "./session-record.js";

describe("describing an action", () => {
  const text = "echo 'Hello from Omega' > /home/omega/note.txt\nrm -rf ~/work\n";

  it("shortens a type action's text for the session record", () => {
    expect(describeComputerAction({ type: "type", text })).toBe('type "echo \'Hello from Omega\' > /home/omega/no..."');
  });

  it("shows the whole text, newlines escaped, for an approval prompt", () => {
    expect(describeComputerActionInFull({ type: "type", text })).toBe('type "echo \'Hello from Omega\' > /home/omega/note.txt\\nrm -rf ~/work\\n"');
    expect(describeComputerActionInFull({ type: "key", keys: "ctrl+s" })).toBe("key ctrl+s");
  });
});
