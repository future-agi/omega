/**
 * `omega doctor --online` said `ok: true` and exited 0 while a model server of the person's own was down: one of several
 * was only a warning, one from providers.json was never asked, and one without its key was not mentioned. Each is in the
 * report now, and the exit code follows it.
 */
import http from "node:http";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type DoctorReport, runDoctorCommand } from "./doctor-command.js";
import { CONFINING_HOST } from "./host-sandbox.test-helper.js";

const KEY = ["made", "up", "server", "key", "0001"].join("-");
let home: string;
let server: http.Server;
let up: string;
let down: string;
let status: number;

const listen = async (one: http.Server): Promise<string> => {
  await new Promise<void>((done) => one.listen(0, "127.0.0.1", done));
  return `http://127.0.0.1:${(one.address() as AddressInfo).port}/v1`;
};

beforeEach(async () => {
  home = mkdtempSync(path.join(tmpdir(), "omega-doctor-servers-"));
  status = 200;
  server = http.createServer((_request, response) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(status === 200 ? { data: [{ id: "m" }] } : {}));
  });
  up = await listen(server);
  // A port that was free a moment ago: nothing answers there.
  const gone = http.createServer();
  down = await listen(gone);
  await new Promise((done) => gone.close(done));
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  rmSync(home, { recursive: true, force: true });
});

function save(name: string, value: unknown): void {
  const folder = path.join(home, ".omega");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(folder, name), JSON.stringify(value));
  chmodSync(path.join(folder, name), 0o600);
}
/** Servers as `omega providers add --auth-env OWN_KEY` and `omega models add` save them. */
const saveServers = (servers: Readonly<Record<string, string>>): void =>
  save("models.json", {
    version: 1,
    providers: Object.fromEntries(
      Object.entries(servers).map(([id, baseUrl]) => [id, { baseUrl, auth: { env: "OWN_KEY" } }]),
    ),
    models: Object.keys(servers).map((provider) => ({ provider, id: "m", contextWindow: 200_000 })),
  });

async function doctor(args: readonly string[], more: NodeJS.ProcessEnv = {}) {
  let out = "";
  const code = await runDoctorCommand(args, {
    env: {
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
      PATH: "",
      OMEGA_DOCTOR_BROWSER_PROBE: "off",
      OWN_KEY: KEY,
      ...more,
    },
    workspace: home,
    ...CONFINING_HOST,
    stdout: { write: (text: string) => ((out += text), true) },
  });
  expect(out).not.toContain(KEY);
  return { code, out };
}
async function online(more: NodeJS.ProcessEnv = {}) {
  const { code, out } = await doctor(["--online", "--json"], more);
  const report = JSON.parse(out) as DoctorReport;
  const of = (id: string) => report.checks.find(({ label }) => label.endsWith(id));
  return { code, report, of, credentials: report.checks.find(({ id }) => id === "credentials") };
}

describe("omega doctor --online with model servers of one's own", () => {
  it("fails when one of several is down, and names it and its address", async () => {
    saveServers({ first: up, second: down });
    const { code, report, of } = await online();
    expect(of("second")).toMatchObject({ status: "fail", fixHint: expect.any(String) });
    expect(of("second")?.measured).toContain(new URL(down).host);
    expect(of("first")).toMatchObject({ status: "ok" });
    expect(report.ok).toBe(false);
    expect(code).toBe(1);
    const { out } = await doctor(["--online"]);
    expect(out).toContain("✗ problems found");
  });

  it("fails when one of several refuses its key", async () => {
    saveServers({ first: up, second: up });
    status = 401;
    const { code, of } = await online();
    expect(of("second")).toMatchObject({
      status: "fail",
      fixCommand: "omega provider rotate second",
    });
    expect(code).toBe(1);
  });

  it("asks a server from providers.json too", async () => {
    const provider = {
      id: "legacy",
      kind: "openai-compatible",
      apiKeyEnv: "OWN_KEY",
      defaultModel: "m",
    };
    save("providers.json", { providers: [{ ...provider, baseUrl: down }] });
    const dead = await online();
    expect(dead.of("legacy")).toMatchObject({ status: "fail" });
    expect(dead.of("legacy")?.measured).toContain(new URL(down).host);
    expect([dead.report.ok, dead.code]).toEqual([false, 1]);
    expect(dead.credentials?.measured).not.toContain("not checked");
    save("providers.json", { providers: [{ ...provider, baseUrl: up }] });
    const alive = await online();
    expect(alive.of("legacy")).toMatchObject({ status: "ok" });
    expect(alive.credentials?.measured).toMatch(/^verified: legacy/u);
    expect(alive.code).toBe(0);
  });

  it("says a server that is saved in both files once", async () => {
    saveServers({ twice: down });
    const provider = { id: "twice", kind: "openai-compatible", apiKeyEnv: "OWN_KEY" };
    save("providers.json", { providers: [{ ...provider, defaultModel: "m", baseUrl: up }] });
    const { code, report } = await online();
    const rows = report.checks.filter(({ id }) => /^(?:model|added)-server$/u.test(id));
    expect(rows.map(({ status }) => status)).toEqual(["ok"]);
    expect(code).toBe(0);
  });

  it("fails when the only one has no key, and does not suggest a sign-in", async () => {
    saveServers({ first: up });
    const { code, report, of, credentials } = await online({ OWN_KEY: "" });
    expect(of("first")).toMatchObject({ status: "fail" });
    expect(of("first")?.measured).toContain("$OWN_KEY is not set");
    expect(credentials).not.toHaveProperty("fixCommand");
    expect([report.ok, code]).toEqual([false, 1]);
  });

  it("only warns about one that cannot be used while another one works", async () => {
    saveServers({ first: up, second: up });
    save("models.json", {
      version: 1,
      providers: {
        first: { baseUrl: up, auth: { env: "OWN_KEY" } },
        second: { baseUrl: up, auth: { env: "OTHER_KEY" } },
      },
      models: ["first", "second"].map((provider) => ({
        provider,
        id: "m",
        contextWindow: 200_000,
      })),
    });
    const { code, of } = await online();
    expect(of("second")).toMatchObject({ status: "warn" });
    expect(of("second")?.measured).toContain("$OTHER_KEY is not set");
    expect(code).toBe(0);
  });

  it("passes when every one answers, and asks nobody offline or without --online", async () => {
    saveServers({ first: up, second: up });
    const all = await online();
    expect([all.report.ok, all.code]).toEqual([true, 0]);
    expect(all.credentials?.measured).toMatch(/^verified: first/u);
    saveServers({ first: down, second: down });
    expect((await online({ OMEGA_OFFLINE: "1" })).code).toBe(0);
    expect((await doctor(["--json"])).code).toBe(0);
  });
});
