// `omega serve --run-store-url <url>` (or OMEGA_STUDIO_RUN_STORE_URL) with --revision-mode: the arguments parse,
// keeping the run store URL and the managed revision settings together. Parsing needs no Postgres and starts no server.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseServeArgs } from "./serve-command.js";

const URL_A = "postgres://omega:Sup3rS3cretPassw0rd@db.example.test:5432/omega?sslmode=verify-full";
const URL_B = "postgresql://other:Sup3rS3cretPassw0rd@db2.example.test:5432/omega?sslmode=require";
let project: string;

beforeEach(() => { project = mkdtempSync(path.join(tmpdir(), "omega-serve-run-store-url-managed-")); });
afterEach(() => { rmSync(project, { recursive: true, force: true }); });

const MODES = [
  { mode: "bootstrap", args: ["--revision-mode", "bootstrap", "--revision-control-port", "0", "--revision-admission-generation", "0"], generation: 0 },
  { mode: "candidate", args: ["--revision-mode", "candidate", "--revision-control-port", "0"], generation: undefined }
] as const;

describe("omega serve --run-store-url with a revision mode", () => {
  for (const { mode, args, generation } of MODES) {
    it(`parses --revision-mode ${mode} with --run-store-url`, () => {
      const parsed = parseServeArgs(["--project", project, "--run-store-url", URL_A, ...args], project, {});
      expect(parsed.runStoreUrl).toBe(URL_A);
      expect(parsed.revisionMode).toBe(mode);
      expect(parsed.revisionControlPort).toBe(0);
      expect(parsed.revisionAdmissionGeneration).toBe(generation);
    });

    it(`parses --revision-mode ${mode} with OMEGA_STUDIO_RUN_STORE_URL`, () => {
      const parsed = parseServeArgs(["--project", project, ...args], project, { OMEGA_STUDIO_RUN_STORE_URL: URL_B });
      expect(parsed.runStoreUrl).toBe(URL_B);
      expect(parsed.revisionMode).toBe(mode);
      expect(parsed.revisionControlPort).toBe(0);
      expect(parsed.revisionAdmissionGeneration).toBe(generation);
    });

    it(`--revision-mode ${mode}: the flag URL wins over OMEGA_STUDIO_RUN_STORE_URL`, () => {
      const parsed = parseServeArgs([`--run-store-url=${URL_A}`, "--project", project, ...args], project, { OMEGA_STUDIO_RUN_STORE_URL: URL_B });
      expect(parsed.runStoreUrl).toBe(URL_A);
      expect(parsed.revisionMode).toBe(mode);
    });
  }
});
