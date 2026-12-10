import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fixtureWorldImportFs, type WorldImportServer, type WorldImportSession } from "./world-import-adapters.js";
import {
  applyWorldImport,
  formatWorldImportApply,
  formatWorldImportPreview,
  formatWorldImportUndo,
  listWorldImportReceipts,
  previewWorldImport,
  undoWorldImport,
  verifyWorldImportChain,
  worldImportJournalPath,
  type WorldImportInstructionSink,
  type WorldImportIo,
  type WorldImportServerSink,
  type WorldImportSessionSink
} from "./world-import.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function tmp(): { workspaceRoot: string; env: NodeJS.ProcessEnv } {
  const dir = mkdtempSync(path.join(tmpdir(), "world-import-"));
  const home = mkdtempSync(path.join(tmpdir(), "omega-home-"));
  return { workspaceRoot: dir, env: { ...process.env, OMEGA_HOME: home } as NodeJS.ProcessEnv };
}

/** A hermes world with one chat, one instruction, one server. */
function hermesFs() {
  return fixtureWorldImportFs("/h", {
    "sessions/a.json": JSON.stringify({ id: "a", title: "Chat A", messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "yo" }] }),
    "AGENTS.md": "# rules\nbe terse",
    "hermes-agent/mcp.json": JSON.stringify({ mcpServers: { fs: { command: "mcp-fs" } } })
  });
}

interface Recorder {
  sessionsAdded: WorldImportSession[];
  sessionsRemoved: string[];
  instrAdded: string[];
  instrRemoved: string[];
  serversAdded: WorldImportServer[];
  serversRemoved: string[];
}

function fakeSinks(rec: Recorder, opts: { serverConnected?: boolean } = {}): {
  sessions: WorldImportSessionSink;
  instructions: WorldImportInstructionSink;
  servers: WorldImportServerSink;
} {
  let n = 0;
  return {
    sessions: {
      async add(s) { rec.sessionsAdded.push(s); const recordId = `rec-${n++}`; return { recordId, sessionId: `chat-import-${s.foreignId}` }; },
      async remove(id) { rec.sessionsRemoved.push(id); }
    },
    instructions: {
      async add({ instruction }) { const ref = `block-${instruction.name}`; rec.instrAdded.push(ref); return { ref }; },
      async remove(ref) { rec.instrRemoved.push(ref); }
    },
    servers: {
      async add(server) { rec.serversAdded.push(server); return { connected: opts.serverConnected ?? true, note: "connected · 3 tools" }; },
      async remove(name) { rec.serversRemoved.push(name); }
    }
  };
}

function newRecorder(): Recorder {
  return { sessionsAdded: [], sessionsRemoved: [], instrAdded: [], instrRemoved: [], serversAdded: [], serversRemoved: [] };
}

describe("previewWorldImport", () => {
  it("summarizes a found world without writing", () => {
    const io: WorldImportIo = { workspaceRoot: "/ws", fs: hermesFs(), home: "/h" };
    const preview = previewWorldImport("hermes", io);
    expect(preview.found).toBe(true);
    expect(preview.empty).toBe(false);
    expect(preview.sessions).toEqual([{ foreignId: "a", title: "Chat A", turns: 1 }]);
    expect(preview.instructions).toEqual([{ name: "AGENTS.md", chars: "# rules\nbe terse".length }]);
    expect(preview.servers).toEqual([{ name: "fs", transport: "stdio" }]);
    const text = formatWorldImportPreview(preview);
    expect(text).toContain("dry run, nothing written yet");
    expect(text).toContain("resumable sessions");
    expect(text).toContain("/import hermes apply");
  });

  it("reports a missing world", () => {
    const io: WorldImportIo = { workspaceRoot: "/ws", fs: fixtureWorldImportFs("/h", {}), home: "/nope" };
    const preview = previewWorldImport("hermes", io);
    expect(preview.found).toBe(false);
    expect(formatWorldImportPreview(preview)).toContain("nothing to import");
  });
});

describe("applyWorldImport", () => {
  it("uses a cryptographic receipt id when the caller does not inject one", async () => {
    const first = tmp();
    const second = tmp();
    const firstResult = await applyWorldImport("hermes", {
      workspaceRoot: first.workspaceRoot,
      env: first.env,
      fs: hermesFs(),
      home: "/h",
      ...fakeSinks(newRecorder())
    });
    const secondResult = await applyWorldImport("hermes", {
      workspaceRoot: second.workspaceRoot,
      env: second.env,
      fs: hermesFs(),
      home: "/h",
      ...fakeSinks(newRecorder())
    });
    expect(firstResult.receiptId).toMatch(/^wi-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
    expect(secondResult.receiptId).toMatch(/^wi-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
    expect(secondResult.receiptId).not.toBe(firstResult.receiptId);
  });

  it("lands every category through its sink and writes a hash-chained receipt", async () => {
    const { workspaceRoot, env } = tmp();
    const rec = newRecorder();
    const io: WorldImportIo = { workspaceRoot, env, fs: hermesFs(), home: "/h", ...fakeSinks(rec), newReceiptId: () => "wi-1" };
    const result = await applyWorldImport("hermes", io);
    expect(result).toMatchObject({ receiptId: "wi-1", landedSessions: 1, landedInstructions: 1, landedServers: 1 });
    expect(rec.sessionsAdded.map((s) => s.foreignId)).toEqual(["a"]);
    expect(rec.serversAdded.map((s) => s.name)).toEqual(["fs"]);
    // Journal on disk, chain verifies under this machine's key.
    const journal = JSON.parse(readFileSync(worldImportJournalPath(workspaceRoot), "utf8"));
    expect(journal.protocol).toBe("omega-world-import-journal/v1");
    expect(journal.receipts).toHaveLength(1);
    expect(verifyWorldImportChain(journal.receipts, env)).toBe(true);
    const text = formatWorldImportApply(result);
    expect(text).toContain("✓ imported from hermes");
    expect(text).toContain("/import undo wi-1");
    expect(text).toContain("connected · 3 tools");
  });

  it("marks a disconnected server saved-disabled but still receipts it", async () => {
    const { workspaceRoot, env } = tmp();
    const rec = newRecorder();
    const io: WorldImportIo = { workspaceRoot, env, fs: hermesFs(), home: "/h", ...fakeSinks(rec, { serverConnected: false }) };
    const result = await applyWorldImport("hermes", io);
    const serverItem = result.items.find((i) => i.kind === "server")!;
    expect(serverItem.note).toContain("saved disabled");
  });

  it("records a skip (never throws) when a category has no sink", async () => {
    const { workspaceRoot, env } = tmp();
    const io: WorldImportIo = { workspaceRoot, env, fs: hermesFs(), home: "/h" };
    const result = await applyWorldImport("hermes", io);
    expect(result.landedSessions).toBe(0);
    expect(result.skipped.some((s) => s.includes("no session sink"))).toBe(true);
    expect(result.skipped.some((s) => s.includes("no server sink"))).toBe(true);
    expect(formatWorldImportApply(result)).toContain("nothing imported from hermes");
  });

  it("chains a second import onto the first", async () => {
    const { workspaceRoot, env } = tmp();
    const rec = newRecorder();
    const io = (id: string): WorldImportIo => ({ workspaceRoot, env, fs: hermesFs(), home: "/h", ...fakeSinks(rec), newReceiptId: () => id });
    await applyWorldImport("hermes", io("wi-1"));
    await applyWorldImport("hermes", io("wi-2"));
    const { receipts, chainOk } = listWorldImportReceipts(workspaceRoot, env);
    expect(chainOk).toBe(true);
    expect(receipts.map((r) => r.id)).toEqual(["wi-2", "wi-1"]); // newest first
  });
});

describe("undoWorldImport", () => {
  it("reverses every landed item and re-seals the journal", async () => {
    const { workspaceRoot, env } = tmp();
    const rec = newRecorder();
    const io: WorldImportIo = { workspaceRoot, env, fs: hermesFs(), home: "/h", ...fakeSinks(rec), newReceiptId: () => "wi-1" };
    await applyWorldImport("hermes", io);
    const undo = await undoWorldImport("wi-1", io);
    expect(undo).toMatchObject({ ok: true, reversed: 3, chainOk: true });
    // Reversed in reverse landing order: server, instruction, session.
    expect(rec.serversRemoved).toEqual(["fs"]);
    expect(rec.instrRemoved).toEqual(["block-AGENTS.md"]);
    expect(rec.sessionsRemoved).toEqual(["rec-0"]);
    // Re-sealed journal still verifies, items now flagged reversed.
    const { receipts, chainOk } = listWorldImportReceipts(workspaceRoot, env);
    expect(chainOk).toBe(true);
    expect(receipts[0]!.items.every((i) => i.reversed === true)).toBe(true);
    expect(formatWorldImportUndo(undo)).toContain("undid 3 landed item");
  });

  it("is idempotent — a second undo reverses nothing", async () => {
    const { workspaceRoot, env } = tmp();
    const rec = newRecorder();
    const io: WorldImportIo = { workspaceRoot, env, fs: hermesFs(), home: "/h", ...fakeSinks(rec), newReceiptId: () => "wi-1" };
    await applyWorldImport("hermes", io);
    await undoWorldImport("wi-1", io);
    const second = await undoWorldImport("wi-1", io);
    expect(second.reversed).toBe(0);
    expect(rec.sessionsRemoved).toHaveLength(1); // not removed twice
  });

  it("reports an unknown receipt id", async () => {
    const { workspaceRoot, env } = tmp();
    const io: WorldImportIo = { workspaceRoot, env, ...fakeSinks(newRecorder()) };
    const undo = await undoWorldImport("nope", io);
    expect(undo).toMatchObject({ ok: false, reversed: 0, chainOk: true });
    expect(undo.failed[0]).toContain("no import receipt nope");
  });

  it("refuses to undo a tampered journal (fail-closed)", async () => {
    const { workspaceRoot, env } = tmp();
    const rec = newRecorder();
    const io: WorldImportIo = { workspaceRoot, env, fs: hermesFs(), home: "/h", ...fakeSinks(rec), newReceiptId: () => "wi-1" };
    await applyWorldImport("hermes", io);
    // Tamper: flip a label without re-computing the hash.
    const file = worldImportJournalPath(workspaceRoot);
    const journal = JSON.parse(readFileSync(file, "utf8"));
    journal.receipts[0].items[0].label = "forged";
    writeFileSync(file, JSON.stringify(journal));
    expect(verifyWorldImportChain(journal.receipts, env)).toBe(false);
    const undo = await undoWorldImport("wi-1", io);
    expect(undo).toMatchObject({ ok: false, chainOk: false, reversed: 0 });
    expect(rec.sessionsRemoved).toHaveLength(0); // nothing reversed from a forged journal
    expect(formatWorldImportUndo(undo)).toContain("failed its integrity check");
  });
});
