// A fork's name carries no value its edit set, whatever it reads like (an API key, a bearer token, a JWT, an ordinary
// word): it is named by the field and the step it belongs to ("Fork: question changed at Input"), wherever it is shown.
import { describe, expect, it } from "vitest";
import { editWords, runVersionName } from "./fork-name.js";

const VALUES = [
  "sk-live-AbC9xY2zQ8wV7uT6sR5pQ4", "sk_live_51HxYzAbCdEf", "pk_test_abcDEF123", "Bearer eyJhbGciOiJIUzI1NiJ9.e30.x",
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9", "ghp_16C7e42F292c6912E7710c838347Ae178B4a", "xoxb-1234-5678-abcdef",
  "AKIAIOSFODNN7EXAMPLE", "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822c", "QmFzZTY0VXJsU2FmZVRva2VuMTIzNDU2Nzg5",
  "right", "Where is parcel B-77?", 3, { name: "REFUND_POLICY" }
];

describe("a fork's name and the values its edit set", () => {
  it("names the edit by its field alone, whatever the value", () => {
    for (const value of VALUES) {
      expect(editWords([{ key: "note", value }])).toBe("note changed");
      expect(editWords([{ key: "route.note", value }], ["route"])).toBe("note changed at Route");
    }
    const name = runVersionName({ relation: "fork", edits: [{ key: "input.question", value: "Bearer eyJhbGciOiJIUzI1NiJ9.e30.x" }] });
    expect(name).toBe("Fork: question changed at Input");
  });

  it("says a removed field was removed", () => {
    expect(editWords([{ key: "route.note", value: undefined }], ["route"])).toBe("note removed at Route");
  });
});
