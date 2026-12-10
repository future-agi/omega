/**
 * Tests for the chat GOVERNED forge-admission wiring (Phase 9A activation). Proves the opt-in contract:
 * flag OFF => no seam (byte-identical adoption), flag ON with a durable store + state root => a seam over a
 * real JSONL promotion ledger, flag ON without durable state => a warning + no seam (never a faked
 * "governed" claim). Deterministic, offline — no model, no forge run.
 */

import { describe, expect, it, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryForgedToolStore } from "@omega/core";
import {
  chatForgeGovernedRequested,
  resolveChatForgeGovernanceLedgerPath,
  resolveChatForgeGovernedAdmission
} from "./forge-governed-wiring.js";

const tmpDirs: string[] = [];
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "omega-forge-gov-"));
  tmpDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

const AGENT_ID = "omega-code-worker-agent";
const NOW = (): string => "2026-07-02T00:00:00.000Z";

describe("chatForgeGovernedRequested — explicit opt-in only", () => {
  it("is false with no flag/env, true with the flag or env, and negatable", () => {
    expect(chatForgeGovernedRequested([], {})).toBe(false);
    expect(chatForgeGovernedRequested(["--forge-governed"], {})).toBe(true);
    expect(chatForgeGovernedRequested([], { OMEGA_FORGE_GOVERNED: "1" } as NodeJS.ProcessEnv)).toBe(true);
    expect(chatForgeGovernedRequested([], { OMEGA_FORGE_GOVERNED: "true" } as NodeJS.ProcessEnv)).toBe(true);
    // --no-forge-governed wins over the flag/env.
    expect(chatForgeGovernedRequested(["--forge-governed", "--no-forge-governed"], {})).toBe(false);
    expect(chatForgeGovernedRequested(["--no-forge-governed"], { OMEGA_FORGE_GOVERNED: "1" } as NodeJS.ProcessEnv)).toBe(false);
  });
});

describe("resolveChatForgeGovernanceLedgerPath — ledger sits with the store or under the state root", () => {
  it("prefers the shared store's directory, else the mind dir, else undefined", () => {
    expect(resolveChatForgeGovernanceLedgerPath("/data/shared/forged-tools.json", "/mind")).toBe(
      join("/data/shared", "promotions.jsonl")
    );
    expect(resolveChatForgeGovernanceLedgerPath(undefined, "/mind")).toBe(join("/mind", "promotions.jsonl"));
    expect(resolveChatForgeGovernanceLedgerPath(undefined, undefined)).toBeUndefined();
  });
});

describe("resolveChatForgeGovernedAdmission — opt-in, fail-closed, no faked governance", () => {
  it("flag OFF => no seam, no warning (adoption path byte-identical)", () => {
    const res = resolveChatForgeGovernedAdmission({
      args: [],
      env: {},
      forgedToolStore: new InMemoryForgedToolStore(),
      forgedToolStorePath: undefined,
      mindDir: scratch(),
      forgedByAgentId: AGENT_ID
    });
    expect(res.governedAdmission).toBeUndefined();
    expect(res.warning).toBeUndefined();
  });

  it("flag ON with a durable store + state root => a seam over a real JSONL ledger under the state root", () => {
    const mindDir = scratch();
    const res = resolveChatForgeGovernedAdmission({
      args: ["--forge-governed"],
      env: {},
      forgedToolStore: new InMemoryForgedToolStore(),
      forgedToolStorePath: undefined,
      mindDir,
      forgedByAgentId: AGENT_ID,
      nowIso: NOW
    });
    expect(res.governedAdmission).toBeDefined();
    expect(res.warning).toBeUndefined();
    expect(res.ledgerPath).toBe(join(mindDir, "promotions.jsonl"));
    // The seam carries the producer identity + the default probe-plan builder + a live admit entrypoint.
    expect(res.governedAdmission!.forgedByAgentId).toBe(AGENT_ID);
    expect(typeof res.governedAdmission!.admit).toBe("function");
    expect(typeof res.governedAdmission!.buildProbePlan).toBe("function");
  });

  it("env opt-in (OMEGA_FORGE_GOVERNED=1) also builds the seam", () => {
    const res = resolveChatForgeGovernedAdmission({
      args: [],
      env: { OMEGA_FORGE_GOVERNED: "1" } as NodeJS.ProcessEnv,
      forgedToolStore: new InMemoryForgedToolStore(),
      forgedToolStorePath: undefined,
      mindDir: scratch(),
      forgedByAgentId: AGENT_ID,
      nowIso: NOW
    });
    expect(res.governedAdmission).toBeDefined();
  });

  it("flag ON but NO durable store => warning + no seam (never a faked in-memory governed claim)", () => {
    const res = resolveChatForgeGovernedAdmission({
      args: ["--forge-governed"],
      env: {},
      forgedToolStore: undefined,
      forgedToolStorePath: undefined,
      mindDir: scratch(),
      forgedByAgentId: AGENT_ID
    });
    expect(res.governedAdmission).toBeUndefined();
    expect(res.warning).toContain("--forge-governed");
    expect(res.warning).toContain("UNGOVERNED");
  });

  it("flag ON with a store but NO state root => warning + no seam (nowhere durable for the ledger)", () => {
    const res = resolveChatForgeGovernedAdmission({
      args: ["--forge-governed"],
      env: {},
      forgedToolStore: new InMemoryForgedToolStore(),
      forgedToolStorePath: undefined,
      mindDir: undefined,
      forgedByAgentId: AGENT_ID
    });
    expect(res.governedAdmission).toBeUndefined();
    expect(res.warning).toBeDefined();
  });
});
