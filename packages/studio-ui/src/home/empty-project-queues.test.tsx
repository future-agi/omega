// The empty project's "can't do yet" list no longer says review queues are not planned: queues ship in Studio.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { EmptyProject, NOT_YET } from "./EmptyProject.js";

describe("empty project and review queues", () => {
  it("lists only hosted review of tests, not annotation queues", () => {
    expect(NOT_YET).toContainEqual(["Hosted review of tests", "not planned for the local Studio"]);
    expect(NOT_YET.map(([what]) => what).join("|")).not.toMatch(/queue/i);
  });
  it("shows the new entry on the first screen", () => {
    const shown = renderToStaticMarkup(<EmptyProject project="scratch" />);
    expect(shown).toContain("Hosted review of tests");
    expect(shown).not.toContain("Annotation queues");
  });
});
