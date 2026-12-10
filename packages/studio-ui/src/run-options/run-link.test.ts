// Written before implementation. These tests must be proved RED/GREEN on the cloud rig, not on this host.
import { describe, expect, it } from "vitest";
import { parseRoute } from "../router/routes.js";
import { runLink } from "./menu-items.js";

describe("runLink", () => {
  it("keeps the local page origin and path and selects the run", () => {
    expect(runLink(new URL("http://127.0.0.1:4190/#/"), "support", "run-1"))
      .toBe("http://127.0.0.1:4190/#/e/support?run=run-1");
  });

  it("keeps the deployed Studio path instead of linking to the origin root", () => {
    expect(runLink(new URL("https://studio.example.test/projects/alpha/studio/index.html?embed=1#/t/old?run=old"), "support", "run-2"))
      .toBe("https://studio.example.test/projects/alpha/studio/index.html#/e/support?run=run-2");
  });

  it("drops every page query and an access-token fragment", () => {
    const location = new URL("https://studio.example.test/studio/?token=query-secret&t=other-secret&access_token=access-secret#t=fragment-secret&/e/old?run=old");
    const link = runLink(location, "support", "run-3");
    expect(link).toBe("https://studio.example.test/studio/#/e/support?run=run-3");
    expect(new URL(link).search).toBe("");
    expect(link).not.toMatch(/secret|access_token|token=|[?&]t=/);
  });

  it("drops tokens and unrelated selection fields inside an existing route fragment", () => {
    const location = new URL("https://studio.example.test/studio/#/e/old?run=old&t=fragment-secret&token=other-secret&node=private-node&step=3");
    expect(runLink(location, "support", "run-4"))
      .toBe("https://studio.example.test/studio/#/e/support?run=run-4");
  });

  it("round-trips encoded entry and run identifiers through the existing route parser", () => {
    const entryId = "support / café?#&";
    const runId = "run / one?token=identifier&two+#";
    const link = runLink(new URL("https://studio.example.test/studio/"), entryId, runId);
    expect(parseRoute(new URL(link).hash)).toEqual({
      kind: "entry", entryId, runId, xray: 0, step: undefined, nodeId: undefined, tab: undefined
    });
    expect([...new URLSearchParams(new URL(link).hash.split("?")[1]).keys()]).toEqual(["run"]);
  });

  it("does not modify the current location or include URL credentials", () => {
    const location = new URL("https://reader:password@studio.example.test/studio/?token=secret#t=fragment-secret");
    const before = location.href;
    expect(runLink(location, "support", "run-5"))
      .toBe("https://studio.example.test/studio/#/e/support?run=run-5");
    expect(location.href).toBe(before);
  });
});
