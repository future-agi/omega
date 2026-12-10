import { cp, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseDeploymentView } from "@omega/agent-server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deployCommand } from "./deploy-command.js";
import { deploymentEndpointLines, deploymentUrlText } from "./deploy-endpoint-output.js";

// How `omega deploy --control-plane` shows the endpoint and Observe metadata an omega-deploy/1 control plane (Omega
// EE's project deployments) adds to a deployment view. Synthetic credentials only; fetch is mocked (no network).
const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const CONTROL_TOKEN = "synthetic-control-plane-token";
const ACCESS_TOKEN = "synthetic-deployment-access-token";
const EE_HOST_ONLY_NOTE = "Reachable from the deployment host only.";
const base = { id: "d1", name: "serve-fixture", revision: 2, status: "live", url: "http://127.0.0.1:4200", studioUrl: null, message: null };
const observe = {
  projectName: "deploy/serve-fixture", captureContent: true, projectId: "project-1", link: "linked",
  linkError: null, alertsDeferred: null
};
const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function run(views: readonly Record<string, unknown>[], json = false) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-deploy-endpoint-")));
  roots.push(root);
  const project = path.join(root, "project");
  await cp(FIXTURE, project, { recursive: true });
  const credential = path.join(root, "cp.token");
  await writeFile(credential, `${CONTROL_TOKEN}\n`, { mode: 0o600 });
  let call = 0;
  const request = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    const view = views[Math.min(call, views.length - 1)]!;
    call += 1;
    return new Response(JSON.stringify(view), { status: call === 1 ? 201 : 200, headers: { "content-type": "application/json" } });
  });
  const out: string[] = [], err: string[] = [];
  const code = await deployCommand([
    "--project", project, "--control-plane", "http://127.0.0.1:4201", "--token-file", credential,
    ...(json ? ["--json"] : [])
  ], { print: (line) => { out.push(line); }, printError: (line) => { err.push(line); }, env: {} });
  expect(request).toHaveBeenCalledTimes(views.length);
  const all = [...out, ...err].join("\n");
  // Neither credential ever reaches the output, in text or JSON.
  expect(all.includes(CONTROL_TOKEN)).toBe(false);
  expect(all.includes(ACCESS_TOKEN)).toBe(false);
  expect(all).not.toContain('"accessToken"');
  return { code, out, err, text: out.join("\n") };
}

const count = (text: string, needle: string) => text.split(needle).length - 1;

describe("control-plane endpoint reach", () => {
  it("prints EE's default host-only note exactly once, without a second CLI-authored warning", async () => {
    const result = await run([{ ...base, urlReach: "deployment-host", urlNote: EE_HOST_ONLY_NOTE, observe }]);
    expect(result.code).toBe(0);
    expect(result.err).toEqual([]);
    expect(result.text).toContain(`URL             ${base.url}`);
    expect(result.out).toContain(`  URL             ${base.url} (reported as reachable only from the deployment host)`);
    expect(count(result.text, EE_HOST_ONLY_NOTE)).toBe(1);
    expect(count(result.text.toLowerCase(), "deployment host only")).toBe(1);
  });

  it("prints the control plane's own note as it is, adding no host-only sentence", async () => {
    const note = "The public endpoint is configured but not serving; this is the deployment-host address.";
    const result = await run([{ ...base, urlReach: "deployment-host", urlNote: note, observe }]);
    expect(result.code).toBe(0);
    expect(count(result.text, note)).toBe(1);
    expect(result.text).not.toContain(EE_HOST_ONLY_NOTE);
  });

  it("does not label a network endpoint as host-only", async () => {
    const result = await run([{ ...base, url: "https://demo.example", urlReach: "network", urlNote: null, observe }]);
    expect(result.code).toBe(0);
    expect(result.text).toContain("https://demo.example");
    expect(result.out).toContain("  URL             https://demo.example (reported as reachable from the network)");
    expect(result.text.toLowerCase()).not.toContain("host only");
  });

  it("shows an unrecognized reach as unknown and still succeeds", async () => {
    const result = await run([{ ...base, urlReach: "public", urlNote: null, observe }]);
    expect(result.code).toBe(0);
    expect(result.err).toEqual([]);
    expect(result.out).toContain(`  URL             ${base.url} (reach unknown or not reported)`);
    expect(result.text).not.toContain("public");
  });

  it("strips terminal control characters from control-plane text", async () => {
    const result = await run([{ ...base, urlReach: "deployment-host", urlNote: "Host only.\u001b[2J\u0007", message: "ok\u001b]0;x\u0007", observe }]);
    expect(result.code).toBe(0);
    expect(result.text).toContain("Host only.[2J");
    expect(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(result.text)).toBe(false);
  });
});

describe("control-plane Observe state", () => {
  it("shows a linked Observe project", async () => {
    const result = await run([{ ...base, observe }]);
    expect(result.code).toBe(0);
    expect(result.text).toMatch(/Observe\s+linked/);
    expect(result.text).toContain("deploy/serve-fixture");
  });

  it.each(["pending", "failing", "off"])("shows Observe %s without claiming traces are linked", async (link) => {
    const result = await run([{ ...base, observe: { ...observe, projectId: null, link,
      linkError: link === "failing" ? { code: "unavailable", message: "The Observe link failed; it is retried." } : null } }]);
    expect(result.code).toBe(0);
    expect(result.text).toMatch(new RegExp(`Observe\\s+${link}`));
    expect(result.text).not.toMatch(/Observe\s+linked/);
    expect(result.text).toContain("traces are not linked");
    if (link === "failing") expect(result.text).toContain("The Observe link failed; it is retried.");
  });

  it("shows an unrecognized Observe state as unknown, never as linked", async () => {
    const result = await run([{ ...base, observe: { ...observe, link: "ready" } }]);
    expect(result.code).toBe(0);
    expect(result.err).toEqual([]);
    expect(result.text).toMatch(/Observe\s+unknown/);
    expect(result.text).not.toMatch(/Observe\s+linked/);
  });

  it("says when the control plane has no Observe relay", async () => {
    const result = await run([{ ...base, observe: null }]);
    expect(result.text).toMatch(/Observe\s+not configured/);
    expect(result.text).not.toMatch(/Observe\s+linked/);
  });

  it("prints legacy views without metadata as before", async () => {
    const result = await run([base]);
    expect(result.code).toBe(0);
    expect(result.err).toEqual([]);
    expect(result.out).toContain("Deployed serve-fixture revision 2: live");
    expect(result.out).toContain(`  URL             ${base.url} (reach unknown or not reported)`);
    expect(result.text).not.toMatch(/Reach|Observe/);
  });
});

describe("live without an endpoint", () => {
  const noEndpoint = { ...base, url: null, urlReach: null, urlNote: null, observe: null };

  it("reports a terminal create answer as live without an endpoint, with exit zero", async () => {
    const result = await run([noEndpoint]);
    expect(result.code).toBe(0);
    expect(result.out.filter((line) => /: live$/.test(line))).toEqual([]);
    expect(result.out).toContain("  revision 2: live (no endpoint reported)");
    expect(result.out).toContain("Deployed serve-fixture revision 2: live (no endpoint reported)");
  });

  it("qualifies a polled live answer that has no endpoint", async () => {
    const result = await run([{ ...noEndpoint, status: "building" }, noEndpoint]);
    expect(result.code).toBe(0);
    expect(result.out).toContain("  revision 2: building");
    expect(result.out.filter((line) => /: live$/.test(line))).toEqual([]);
    expect(result.out).toContain("  revision 2: live (no endpoint reported)");
    expect(result.out).toContain("Deployed serve-fixture revision 2: live (no endpoint reported)");
  });

  it("does not turn a failure with an earlier endpoint into success", async () => {
    const result = await run([{ ...base, status: "failed", message: "Image build failed.", urlReach: "deployment-host", urlNote: EE_HOST_ONLY_NOTE, observe: null }]);
    expect(result.code).toBe(1);
    expect(result.text).not.toContain("Deployed serve-fixture");
    expect(result.err.join("\n")).toContain("Image build failed.");
  });
});

describe("control-plane JSON output", () => {
  it("adds the endpoint and Observe metadata without changing the wire status", async () => {
    const fields = { urlReach: "deployment-host", urlNote: EE_HOST_ONLY_NOTE, observe };
    const result = await run([{ ...base, ...fields, accessToken: ACCESS_TOKEN }], true);
    expect(result.code).toBe(0);
    expect(result.out).toHaveLength(1);
    expect(JSON.parse(result.text)).toMatchObject({ ...base, ...fields, displayStatus: "live" });
  });

  it("keeps live/null from the control plane and adds a live-without-endpoint display status", async () => {
    const result = await run([{ ...base, url: null, urlReach: null, urlNote: null, observe: null }], true);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.text)).toMatchObject({
      status: "live", url: null, urlReach: null, urlNote: null, observe: null, displayStatus: "live-without-endpoint"
    });
  });

  it("reports unrecognized metadata as unknown in JSON", async () => {
    const result = await run([{ ...base, urlReach: "public", observe: { ...observe, link: "ready", extra: "internal" } }], true);
    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.text);
    expect(parsed).toMatchObject({ urlReach: "unknown", observe: { link: "unknown" } });
    expect(result.text).not.toContain("internal");
  });

  it("leaves metadata out of JSON when the control plane does not report it", async () => {
    const result = await run([base], true);
    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.text);
    expect(parsed).toMatchObject({ ...base, displayStatus: "live" });
    expect(["urlReach", "urlNote", "observe"].filter((key) => Object.hasOwn(parsed, key))).toEqual([]);
  });
});

describe("prototype pollution never supplies display metadata", () => {
  // A linked Observe object, an unrecognized reach and a non-string note on Object.prototype, as a pollution bug
  // elsewhere in the process would leave them, stay installed while the view is parsed and rendered.
  async function polluted<T>(body: () => Promise<T> | T): Promise<T> {
    const proto = Object.prototype as Record<string, unknown>;
    proto.urlReach = "public";
    proto.urlNote = 42;
    proto.observe = observe;
    try {
      return await body();
    } finally {
      delete proto.urlReach;
      delete proto.urlNote;
      delete proto.observe;
    }
  }

  it.each(["network", "deployment-host"])("does not qualify a URL using inherited %s reach", (urlReach) => {
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "urlReach");
    let text: string;
    try {
      Object.defineProperty(Object.prototype, "urlReach", { configurable: true, writable: true, value: urlReach });
      text = deploymentUrlText(parseDeploymentView(JSON.parse(JSON.stringify(base))));
    } finally {
      if (previous === undefined) Reflect.deleteProperty(Object.prototype, "urlReach");
      else Object.defineProperty(Object.prototype, "urlReach", previous);
    }
    expect(text).toBe(`${base.url} (reach unknown or not reported)`);
  });

  it("renders no endpoint or Observe line for a view that omits the metadata", async () => {
    const lines = await polluted(() => deploymentEndpointLines(parseDeploymentView(JSON.parse(JSON.stringify(base)))));
    expect(lines).toEqual([]);
  });

  it("renders only the metadata the view holds itself", async () => {
    const lines = await polluted(() => deploymentEndpointLines(parseDeploymentView(JSON.parse(JSON.stringify({ ...base, urlReach: "network" })))));
    expect(lines).toEqual([]);
  });

  it("prints a legacy deployment without inherited Reach, Note or Observe lines", async () => {
    const result = await polluted(() => run([base]));
    expect(result.code).toBe(0);
    expect(result.err).toEqual([]);
    expect(result.out).toContain("Deployed serve-fixture revision 2: live");
    expect(result.text).not.toMatch(/Reach|Note|Observe/);
  });
});

// Missing URLs never acquire a reach claim, even if metadata says otherwise.
it.each(["deployment-host", "network", "unknown", null, undefined])("does not qualify an absent URL (%s)", async (urlReach) => {
  const result = await run([{ ...base, url: null, urlReach }]);
  expect(result.out).toContain("  URL             (the control plane gave none)");
  expect(result.text).not.toMatch(/reported as reachable|reach unknown/);
});
