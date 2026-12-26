import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { OmegaProviderStore } from "../providers/provider-store.js";
import { runDoctorCommand } from "./doctor-command.js";

const GOOD = "team-good-key-1";

describe("omega doctor --online and the providers the person added", () => {
  let home: string;
  let server: Server;
  let base: string;
  let requests: {
    line: string;
    key: string | undefined;
    version: string | undefined;
    tenant: string | undefined;
  }[];

  beforeEach(async () => {
    home = mkdtempSync(path.join(tmpdir(), "omega-doctor-own-"));
    mkdirSync(path.join(home, "ws"));
    requests = [];
    server = createServer((request, response) => {
      const bearer = request.headers.authorization?.replace("Bearer ", "");
      const key = bearer ?? (request.headers["x-api-key"] as string | undefined);
      requests.push({
        line: `${request.method} ${request.url}`,
        key,
        version: request.headers["anthropic-version"] as string | undefined,
        tenant: request.headers["x-tenant"] as string | undefined,
      });
      if (request.url?.startsWith("/moved") === true) {
        response.writeHead(302, { location: `${base}/elsewhere` }).end();
        return;
      }
      if (request.url?.startsWith("/bare") === true) {
        response.writeHead(404).end();
        return;
      }
      if (request.url?.startsWith("/open") !== true && key !== GOOD) {
        response.writeHead(401, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: `Incorrect API key provided: ${key}` } }));
        return;
      }
      response.writeHead(200, { "content-type": "application/json" }).end(`{"data":[]}`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(home, { recursive: true, force: true });
  });

  function providers(entries: Record<string, unknown>): void {
    const models = Object.keys(entries)
      .filter((provider) => provider !== "empty")
      .map((provider) => ({ provider, id: "m1", contextWindow: 200000 }));
    writeFileSync(
      path.join(home, "models.json"),
      JSON.stringify({ version: 1, providers: entries, models }),
    );
  }

  async function doctor(args: string[], env: Record<string, string> = {}) {
    let out = "";
    let err = "";
    const code = await runDoctorCommand(args, {
      env: { OMEGA_HOME: home, PATH: "", ...env },
      workspace: path.join(home, "ws"),
      stdout: {
        write: (value: string) => {
          out += value;
          return true;
        },
      },
      stderr: {
        write: (value: string) => {
          err += value;
          return true;
        },
      },
    });
    return { code, out, err: err.trimEnd().split("\n").sort() };
  }

  it("asks each one for its list of models, with its own key, and says what it answered", async () => {
    const account = await new OmegaProviderStore({ env: { OMEGA_HOME: home } }).addAccount({
      providerId: "stored",
      authMethod: "api-key",
      label: "stored key",
      material: { kind: "api-key", secret: new RedactedSecret("stored-wrong-key-2", "stored") },
    });
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const free = `127.0.0.1:${(closed.address() as AddressInfo).port}`;
    await new Promise((resolve) => closed.close(resolve));
    providers({
      good: {
        baseUrl: `${base}/v1`,
        auth: { env: "GOOD_KEY" },
        headers: { "x-tenant": { env: "TENANT" } },
      },
      empty: { baseUrl: `${base}/empty`, auth: { env: "GOOD_KEY" } },
      wrong: { baseUrl: `${base}/v1`, auth: { env: "WRONG_KEY" } },
      stored: { baseUrl: `${base}/v1`, auth: { credential: account.id } },
      unset: { baseUrl: `${base}/unset`, auth: { env: "UNSET_KEY" } },
      local: { baseUrl: `${base}/open/v1` },
      bare: { baseUrl: `${base}/bare/v1`, auth: { env: "GOOD_KEY" } },
      moved: { baseUrl: `${base}/moved`, auth: { env: "GOOD_KEY" } },
      gone: { baseUrl: `http://${free}/v1`, auth: { env: "GOOD_KEY" } },
    });
    writeFileSync(
      path.join(home, "providers.json"),
      JSON.stringify({
        ...(JSON.parse(readFileSync(path.join(home, "providers.json"), "utf8")) as object),
        providers: [
          {
            id: "claude",
            label: "Relay",
            kind: "anthropic",
            baseUrl: `${base}/claude`,
            apiKeyEnv: "GOOD_KEY",
            defaultModel: "m1",
            models: ["m1"],
          },
        ],
      }),
    );
    const env = { GOOD_KEY: GOOD, WRONG_KEY: "env-wrong-key-3", TENANT: "blue" };

    const { err } = await doctor(["--online"], env);
    const text = err.join("\n");
    const lineOf = (id: string) => err.find((line) => line.startsWith(`omega doctor: ${id} (`));
    expect(lineOf("good")).toBe(
      `omega doctor: good (${base}/v1) answers, and it did not refuse the key.`,
    );
    expect(lineOf("claude")).toBe(
      `omega doctor: claude (${base}/claude) answers, and it did not refuse the key.`,
    );
    expect(lineOf("local")).toBe(`omega doctor: local (${base}/open/v1) answers.`);
    expect(lineOf("wrong")).toBe(
      `omega doctor: wrong (${base}/v1) refused the key in $WRONG_KEY. Correct $WRONG_KEY, then run this again.`,
    );
    expect(lineOf("stored")).toContain(
      `refused its stored key. Enter the right key with \`omega provider rotate ${account.id}\``,
    );
    expect(lineOf("unset")).toContain(
      "was not checked: it has no key here. Set $UNSET_KEY, then run this again.",
    );
    expect(lineOf("bare")).toContain(
      "(HTTP 404), so the key was not checked. A chat may still work.",
    );
    expect(lineOf("moved")).toContain("(HTTP 302), so the key was not checked.");
    expect(lineOf("gone")).toContain(
      `gone (http://${free}/v1) cannot be reached. Could not reach ${free}`,
    );
    expect(text).toContain(
      "omega doctor: empty is not in use, so it was not checked: no models yet (omega models add",
    );
    expect(err).toHaveLength(10);
    expect(text).not.toMatch(/wrong-key-|team-good-key/u);

    // One free request each, to its own address only: no chat, no message, and a redirect is not followed.
    expect(requests.map((request) => request.line).sort()).toEqual([
      "GET /bare/v1/models",
      "GET /claude/v1/models",
      "GET /moved/models",
      "GET /open/v1/models",
      "GET /v1/models",
      "GET /v1/models",
      "GET /v1/models",
    ]);
    const claude = requests.find((request) => request.line === "GET /claude/v1/models");
    expect(claude).toMatchObject({ key: GOOD, version: "2023-06-01" });
    expect(requests.find((request) => request.line === "GET /open/v1/models")?.key).toBeUndefined();
    expect(requests.filter((request) => request.tenant === "blue")).toHaveLength(1);
  }, 30_000); // the first run also loads the checks of the doctor

  it.each([
    {
      what: "a providers.json that is not JSON",
      broken: () =>
        writeFileSync(path.join(home, "providers.json"), `{ "k": "stored-canary-key-4" broken`, {
          mode: 0o600,
        }),
      line: /^omega doctor: faulty was not checked: Could not read .*providers\.json: not valid JSON\./mu,
    },
    {
      what: "a providers.json that cannot be read",
      broken: () => mkdirSync(path.join(home, "providers.json")),
      line: /^omega doctor: faulty was not checked: /mu,
    },
  ])(
    "still prints the whole report with $what, and says what was not checked",
    async ({ broken, line }) => {
      broken();
      const env = { GOOD_KEY: GOOD };
      const plain = await doctor([], env);
      const plainJson = await doctor(["--json"], env);
      providers({
        faulty: { baseUrl: `${base}/v1`, auth: { credential: "acct_faulty_1" } },
        good: { baseUrl: `${base}/v1`, auth: { env: "GOOD_KEY" } },
      });
      const text = await doctor(["--online"], env);
      const json = await doctor(["--online", "--json"], env);
      expect(plain.out).toContain("omega doctor — checking your setup");
      expect(text.out.split("\n").length).toBeGreaterThanOrEqual(plain.out.split("\n").length);
      expect((JSON.parse(json.out) as { checks: unknown[] }).checks.length).toBe(
        (JSON.parse(plainJson.out) as { checks: unknown[] }).checks.length,
      );
      expect([text.code, json.code]).toEqual([plain.code, plainJson.code]);
      for (const { err } of [text, json]) {
        expect(err.join("\n")).toMatch(line);
        expect(err.join("\n")).toContain(`good (${base}/v1) answers`);
        expect(err.join("\n")).not.toContain("canary");
      }
    },
    30_000,
  );

  it("says that the providers in a broken models.json were not checked", async () => {
    writeFileSync(path.join(home, "models.json"), "{ broken");
    const { out, err } = await doctor(["--online"]);
    expect(out).toContain("omega doctor — checking your setup");
    expect(err.join("\n")).toMatch(
      /^omega doctor: the providers in a file with an error were not checked: .*models\.json/u,
    );
  });

  it("does not show a key that was saved as the name of a variable", async () => {
    const pasted = ["hf", "shortCANARY77"].join("_");
    providers({ pasted: { baseUrl: `${base}/v1`, auth: { env: pasted } } });
    expect((await doctor(["--online"])).err).toEqual([
      `omega doctor: pasted (${base}/v1) was not checked: the variable name saved for its key looks like a key, so it is not shown. Put the NAME of the variable there.`,
    ]);
  });

  it("leaves standard output and the exit code alone, also with --json", async () => {
    const env = { WRONG_KEY: "env-wrong-key-3" };
    for (const args of [["--online"], ["--online", "--json"]]) {
      rmSync(path.join(home, "models.json"), { force: true });
      const before = await doctor(args, env);
      providers({ wrong: { baseUrl: `${base}/v1`, auth: { env: "WRONG_KEY" } } });
      const after = await doctor(args, env);
      expect(after.code).toBe(before.code);
      expect(after.out).toBe(before.out);
      expect(before.err).toEqual([""]);
      expect(after.err).toHaveLength(1);
    }
  });

  it("sends nothing without --online or with OMEGA_OFFLINE=1", async () => {
    providers({ good: { baseUrl: `${base}/v1`, auth: { env: "GOOD_KEY" } } });
    expect((await doctor([], { GOOD_KEY: GOOD })).err).toEqual([""]);
    expect((await doctor(["--online"], { GOOD_KEY: GOOD, OMEGA_OFFLINE: "1" })).err).toEqual([
      "omega doctor: the providers you added (good) were not checked: OMEGA_OFFLINE=1 is set.",
    ]);
    expect(requests).toEqual([]);
  });
});
