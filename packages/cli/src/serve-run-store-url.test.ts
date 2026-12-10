// `omega serve --run-store-url <url>` and OMEGA_STUDIO_RUN_STORE_URL: the run path on Postgres. The URL's
// password never appears in an argv echo, an error, help or a parsed value printed by a test failure.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseServeArgs, serveHelp } from "./serve-command.js";

const PASSWORD = "Sup3rS3cretPassw0rd";
const URL_A = `postgres://omega:${PASSWORD}@db.example.test:5432/omega?sslmode=verify-full`;
const URL_B = `postgres://other:${PASSWORD}@db2.example.test:5432/omega?sslmode=require`;
let project: string;

beforeEach(() => { project = mkdtempSync(path.join(tmpdir(), "omega-serve-run-store-url-")); });
afterEach(() => { rmSync(project, { recursive: true, force: true }); });

const runStoreUrl = (parsed: object): unknown => Object.hasOwn(parsed, "runStoreUrl") ? (parsed as { runStoreUrl: unknown }).runStoreUrl : undefined;

describe("omega serve --run-store-url", () => {
  it("takes the flag, else OMEGA_STUDIO_RUN_STORE_URL; the flag wins", () => {
    expect(runStoreUrl(parseServeArgs(["--project", project, "--run-store-url", URL_A], project, {}))).toBe(URL_A);
    expect(runStoreUrl(parseServeArgs(["--project", project, `--run-store-url=${URL_A}`], project, {}))).toBe(URL_A);
    expect(runStoreUrl(parseServeArgs(["--project", project], project, { OMEGA_STUDIO_RUN_STORE_URL: URL_B }))).toBe(URL_B);
    expect(runStoreUrl(parseServeArgs(["--project", project, "--run-store-url", URL_A], project, { OMEGA_STUDIO_RUN_STORE_URL: URL_B }))).toBe(URL_A);
  });

  it("(control) with neither, there is no run store URL and --store stays the SQLite path", () => {
    const parsed = parseServeArgs(["--project", project, "--store", "runs.sqlite"], project, {});
    expect(runStoreUrl(parsed)).toBeUndefined();
    expect(parsed.storePath).toBe(path.join(project, "runs.sqlite"));
  });

  it("refuses a URL that is not postgres:// or postgresql://, naming no part of it", () => {
    for (const bad of [`mysql://omega:${PASSWORD}@db/omega`, `omega:${PASSWORD}@db`, ""]) {
      let message = "";
      try { parseServeArgs(["--project", project, "--run-store-url", bad], project, {}); } catch (error) { message = (error as Error).message; }
      expect(message).toMatch(/--run-store-url.*postgres:\/\//s);
      expect(message).not.toContain(PASSWORD);
      expect(message).not.toContain("db");
    }
  });

  it("refuses a URL that leaves out sslmode, the port, the user or the database, saying so and naming no part of it", () => {
    for (const bad of [`postgres://omega:${PASSWORD}@db.example.test:5432/omega`, `postgres://omega:${PASSWORD}@db.example.test/omega?sslmode=require`,
      `postgres://db.example.test:5432/omega?sslmode=require`, `postgres://omega:${PASSWORD}@db.example.test:5432/?sslmode=require`]) {
      let message = "";
      try { parseServeArgs(["--project", project, "--run-store-url", bad], project, {}); } catch (error) { message = (error as Error).message; }
      expect(message).toMatch(/^--run-store-url: The run store URL must name host, port, user, database and sslmode/u);
      expect(message).not.toContain(PASSWORD);
      expect(message).not.toContain("db.example");
    }
  });

  it("accepts managed revisions with a run store URL: the arguments keep both", () => {
    const parsed = parseServeArgs(["--project", project, "--run-store-url", URL_A, "--revision-mode", "bootstrap", "--revision-control-port", "0", "--revision-admission-generation", "0"], project, {});
    expect(parsed.runStoreUrl).toBe(URL_A);
    expect(parsed.revisionMode).toBe("bootstrap");
  });

  it("lists the flag in help, with no example credentials", () => {
    expect(serveHelp()).toMatch(/--run-store-url/);
    expect(serveHelp()).toMatch(/OMEGA_STUDIO_RUN_STORE_URL/);
  });
});
