import type { StudioInfo } from "@omega/studio-protocol/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { Header } from "./Header.js";

const baseInfo: StudioInfo = {
  protocol: "studio-protocol/1.0",
  supported: ["1.0"],
  server: { name: "omega serve", version: "0.0.1" },
  project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 },
  capabilities: [],
  store: { kind: "memory", location: null, deletesRuns: true },
  tracing: { futureAgi: "off" },
  docs: { openapi: null, html: null },
  limits: { maxBodyBytes: 1024, outputTruncationBytes: 262144 }
};
const stamp: NonNullable<StudioInfo["deployment"]> = { name: "support-bot", revision: 7 };
const served: StudioInfo = { ...baseInfo, deployment: stamp };
const header = <Header project="support-desk" entry={undefined} waiting={0} live theme="system" onTheme={() => undefined} />;
const text = (html: string): string => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

function inherited<T extends object, K extends keyof T>(value: T, key: K): T {
  const result = { ...value };
  Reflect.deleteProperty(result, key);
  Object.setPrototypeOf(result, { [key]: value[key] });
  return result;
}

async function renderedHeader(info: StudioInfo | undefined): Promise<string> {
  const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
  if (info !== undefined) {
    vi.spyOn(connection.api, "info").mockResolvedValue(info);
    expect((await connection.probe()).kind).toBe("ready");
  }
  return renderToStaticMarkup(<ConnectionProvider connection={connection}>{header}</ConnectionProvider>);
}

async function rendered(info: StudioInfo | undefined): Promise<string> {
  // Behind omega serve the header also carries the signed-in chip (header-caller.test.tsx); these tests are about the deployment's identity.
  return (await renderedHeader(info)).replace(/<span class="caller">.*?<\/button><\/span>/s, "");
}

function expectNoDeployment(html: string): void {
  expect(text(html)).toBe("Studio support-desk · Omega Projects Runs Review");
  expect(html).not.toContain("Deployment ");
  expect(html).not.toContain("revision");
}

afterEach(() => { vi.restoreAllMocks(); });

describe("the header's deployment identity", () => {
  it("scans the whole served header for private deployment details and counts its buttons", async () => {
    const html = await renderedHeader(served);
    expect(html).toContain('data-testid="caller-chip"');
    expect(html).not.toMatch(/OMEGA_DEPLOY_|127\.0\.0\.1|4190/);
    expect(html.match(/<button\b/g)).toHaveLength(4); // Places, Review, Caller and theme.
  });

  it("names the served deployment and its numeric revision with the full identity on hover", async () => {
    const html = await rendered(served);
    expect(text(html)).toContain("support-bot · revision 7");
    expect(html).toContain('title="Deployment support-bot, revision 7"');
    expect(html).not.toMatch(/OMEGA_DEPLOY_|127\.0\.0\.1|4190/);
    expect(html.match(/<button\b/g)).toHaveLength(3); // the places menu (drawn on a phone), Review and the theme; Runs is a link to the Runs page
    expect(html).toMatch(/<a [^>]*href="#\/runs"[^>]*data-testid="runs-open"[^>]*>Runs<\/a>/);
  });

  it("keeps the deployment name as given and shows the supplied revision", async () => {
    const html = await rendered({ ...baseInfo, deployment: { name: "Support Bot", revision: 12 } });
    expect(text(html)).toContain("Support Bot · revision 12");
    expect(html).toContain('title="Deployment Support Bot, revision 12"');
  });

  const hiddenCases: readonly { readonly name: string; readonly info: StudioInfo }[] = [
    { name: "an older server with no deployment field", info: baseInfo },
    { name: "a served project with a null deployment", info: { ...baseInfo, deployment: null } },
    { name: "omega dev without a deployment", info: { ...baseInfo, server: { name: "omega dev", version: "0.0.1" } } },
    { name: "omega dev even when a stamp is present", info: { ...served, server: { name: "omega dev", version: "0.0.1" } } },
    { name: "an inherited deployment field", info: inherited(served, "deployment") },
    { name: "an inherited server field", info: inherited(served, "server") },
    { name: "an inherited server name", info: { ...served, server: inherited(served.server, "name") } },
    { name: "an inherited deployment name", info: { ...served, deployment: inherited(stamp, "name") } },
    { name: "an inherited deployment revision", info: { ...served, deployment: inherited(stamp, "revision") } }
  ];
  it.each(hiddenCases)("adds nothing for $name", async ({ info }) => {
    expectNoDeployment(await rendered(info));
  });

  it("scans the whole header for hidden deployment text, caller chip included", async () => {
    for (const { name, info } of hiddenCases) {
      const html = await renderedHeader(info);
      const signedIn = info.server.name === "omega serve";
      expect(html.includes('data-testid="caller-chip"'), name).toBe(signedIn);
      expect(text(html), name).toBe(`Studio support-desk · Omega Projects Runs Review${signedIn ? " Caller" : ""}`);
      expect(html, name).not.toContain("Deployment ");
      expect(html, name).not.toContain("revision");
    }
  });

  it("does not read an inherited deployment getter", async () => {
    const read = vi.fn(() => stamp);
    const info: StudioInfo = { ...baseInfo };
    Object.setPrototypeOf(info, Object.defineProperty({}, "deployment", { get: read }));
    expectNoDeployment(await rendered(info));
    expect(read).not.toHaveBeenCalled();
  });

  it("adds nothing before the server answers", async () => {
    expectNoDeployment(await rendered(undefined));
  });

  it("still renders the project without a connection provider", () => {
    expectNoDeployment(renderToStaticMarkup(header));
  });
});
