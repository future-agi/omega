import { describe, expect, it } from "vitest";
import { DeployProtocolError, parseDeploymentView } from "./protocol.js";

// The optional endpoint and Observe metadata an omega-deploy/1 control plane (Omega EE's project deployments) may add
// to a deployment view: `urlReach`/`urlNote` (who can reach `url`) and `observe` (where its traces land).
const base = { id: "d1", name: "demo", revision: 1, status: "live", url: "http://127.0.0.1:4200", studioUrl: null, message: null };
const observe = {
  projectName: "deploy/demo", captureContent: true, projectId: "project-1", link: "linked",
  linkError: null, alertsDeferred: { reason: "plan_limit" }
};
const unknownObserve = { projectName: null, captureContent: null, projectId: null, link: "unknown", linkError: null, alertsDeferred: null };

describe("deployment endpoint and Observe metadata", () => {
  it.each([
    ["deployment-host", "Reachable from the deployment host only."],
    ["deployment-host", "The public endpoint is configured but not serving."],
    ["network", null],
    [null, null]
  ])("preserves URL reach %s and the control plane's note %s", (urlReach, urlNote) => {
    const fields = { urlReach, urlNote, observe };
    expect(parseDeploymentView({ ...base, ...fields })).toEqual({ ...base, ...fields });
  });

  it.each(["linked", "pending", "failing", "off"])("preserves Observe state %s and its metadata", (link) => {
    const value = {
      ...observe, link, projectId: link === "linked" ? "project-1" : null, alertsDeferred: null,
      linkError: link === "failing" ? { code: "unavailable", message: "The Observe link failed; it is retried." } : null
    };
    expect(parseDeploymentView({ ...base, observe: value })).toEqual({ ...base, observe: value });
  });

  it("preserves explicit null metadata, including live without an endpoint", () => {
    const value = { ...base, url: null, urlReach: null, urlNote: null, observe: null };
    expect(parseDeploymentView(value)).toEqual(value);
  });

  it("keeps views without the optional metadata unchanged (no added keys)", () => {
    expect(parseDeploymentView(base)).toEqual(base);
    expect(Object.keys(parseDeploymentView(base)).sort()).toEqual(Object.keys(base).sort());
  });

  it("tolerates an unrecognized URL reach as unknown instead of failing the deploy", () => {
    expect(parseDeploymentView({ ...base, urlReach: "public", urlNote: null })).toEqual({ ...base, urlReach: "unknown", urlNote: null });
    expect(parseDeploymentView({ ...base, urlReach: 7 })).toEqual({ ...base, urlReach: "unknown" });
  });

  it("tolerates an unrecognized Observe link state as unknown", () => {
    expect(parseDeploymentView({ ...base, observe: { ...observe, link: "ready" } })).toEqual({ ...base, observe: { ...observe, link: "unknown" } });
    expect(parseDeploymentView({ ...base, observe: { ...observe, link: undefined } })).toEqual({ ...base, observe: { ...observe, link: "unknown" } });
  });

  it.each([
    [{ urlNote: 123 }, { urlNote: null }],
    [{ observe: "linked" }, { observe: unknownObserve }],
    [{ observe: [observe] }, { observe: unknownObserve }],
    [{ observe: { ...observe, captureContent: "true" } }, { observe: { ...observe, captureContent: null } }],
    [{ observe: { ...observe, projectName: 5, projectId: false } }, { observe: { ...observe, projectName: null, projectId: null } }],
    [{ observe: { ...observe, link: "failing", linkError: { code: 1, message: "retry" } } }, { observe: { ...observe, link: "failing", linkError: null } }],
    [{ observe: { ...observe, alertsDeferred: { reason: false } } }, { observe: { ...observe, alertsDeferred: null } }]
  ])("never throws on malformed optional display metadata: %j", (fields, expected) => {
    expect(parseDeploymentView({ ...base, ...fields })).toEqual({ ...base, ...expected });
  });

  it("projects only the documented Observe fields", () => {
    const parsed = parseDeploymentView({ ...base, observe: { ...observe, internalExtra: "not-public" } });
    expect(parsed).toEqual({ ...base, observe });
    expect(JSON.stringify(parsed)).not.toContain("not-public");
  });

  it("never carries a create-only access token into the parsed view", () => {
    const parsed = parseDeploymentView({ ...base, urlReach: "network", urlNote: null, observe, accessToken: "synthetic-access-token" });
    expect(JSON.stringify(parsed).includes("synthetic-access-token")).toBe(false);
    expect(Object.hasOwn(parsed, "accessToken")).toBe(false);
  });

  it("ignores metadata a polluted Object.prototype offers", () => {
    const proto = Object.prototype as Record<string, unknown>;
    proto.urlReach = "network";
    proto.observe = observe;
    let parsed: unknown;
    try {
      parsed = parseDeploymentView(JSON.parse(JSON.stringify(base)));
    } finally {
      delete proto.urlReach;
      delete proto.observe;
    }
    expect(Object.keys(parsed as object).sort()).toEqual(Object.keys(base).sort());
  });

  it("still rejects an unknown deployment status (a wire field, not display metadata)", () => {
    expect(() => parseDeploymentView({ ...base, status: "ready", urlReach: "network" })).toThrow(DeployProtocolError);
  });
});
