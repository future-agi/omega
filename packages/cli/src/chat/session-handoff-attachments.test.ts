/** The files of a task that is handed over: kept with the queue, sealed with their record, and uploaded before the task runs. */
import { createHmac } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sha256Of, type PreparedAttachment } from "./browser-upload-attachments.js";
import {
  drainPendingSessionHandoffs,
  fileSessionHandoffStore,
  resolveSessionHandoffStorePath,
  sessionHandoffKeyPath,
  stageSessionHandoffAttachments,
  withSessionHandoffAttachments,
  type SessionHandoffFireOutcome,
  type SessionHandoffRecord,
} from "./session-handoff.js";

const posix = process.platform !== "win32";
const NOW = 1_750_000_000_000;
const roots: string[] = [];
const folder = (prefix: string): string => {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
};
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const file = (name: string, text: string, mimeType = "image/png"): PreparedAttachment => {
  const bytes = Uint8Array.from(Buffer.from(text, "latin1"));
  return { name, mimeType, bytes, sha256: sha256Of(bytes) };
};
const SHOT = file("shot.png", "\x89PNG\x00\xff");
const PLAN = file("plan.pdf", "%PDF-1", "application/pdf");

function queue() {
  const workspaceRoot = folder("omega-handoff-files-");
  const env = { ...process.env, OMEGA_HOME: folder("omega-handoff-home-") };
  const store = fileSessionHandoffStore(workspaceRoot, { env, now: () => new Date(NOW) });
  const push = (files: readonly PreparedAttachment[], digest = "user: look") =>
    store.append({
      sessionId: "chat-1",
      projectId: "proj-1",
      instruction: "look at the files",
      target: "hosted",
      turns: 1,
      transcriptDigest: digest,
      ...(files.length === 0
        ? {}
        : { attachments: stageSessionHandoffAttachments(workspaceRoot, files) }),
    }).record;
  const queueFile = resolveSessionHandoffStorePath(workspaceRoot);
  const change = (edit: (record: Record<string, any>) => void): void => {
    const saved = JSON.parse(readFileSync(queueFile, "utf8"));
    edit(saved.records[0]);
    writeFileSync(queueFile, JSON.stringify(saved));
  };
  const staged = path.join(workspaceRoot, ".omega", "handoff-attachments");
  return { workspaceRoot, env, store, push, change, staged };
}

const drain = (
  { store, workspaceRoot }: ReturnType<typeof queue>,
  options: Omit<Parameters<typeof withSessionHandoffAttachments>[0], "workspaceRoot">,
  now = NOW,
) =>
  drainPendingSessionHandoffs({
    store,
    now,
    fire: withSessionHandoffAttachments({ workspaceRoot, ...options }),
  });
const completed = async (): Promise<SessionHandoffFireOutcome> => ({
  status: "completed",
  runId: "run-1",
});

describe("the files of a handed over task", () => {
  it("are kept with the queue, for their owner only, and the record says what they are", () => {
    const own = queue();
    const record = own.push([SHOT, PLAN, { ...SHOT, name: "../../again.png" }]);
    expect(record.attachments?.files).toEqual([
      {
        name: "shot.png",
        mimeType: "image/png",
        bytes: SHOT.bytes.byteLength,
        sha256: SHOT.sha256,
      },
      { name: "plan.pdf", mimeType: "application/pdf", bytes: 6, sha256: PLAN.sha256 },
      {
        name: "again.png",
        mimeType: "image/png",
        bytes: SHOT.bytes.byteLength,
        sha256: SHOT.sha256,
      },
    ]);
    const [made] = readdirSync(own.staged);
    const names = readdirSync(path.join(own.staged, made!));
    expect(names).toHaveLength(3);
    if (posix)
      for (const name of names)
        expect(statSync(path.join(own.staged, made!, name)).mode & 0o777).toBe(0o600);
    expect(own.store.load()).toMatchObject({ chainOk: true, records: [{ id: record.id }] });
  });

  it("are uploaded in their order before the task runs", async () => {
    const own = queue();
    own.push([SHOT, PLAN]);
    const steps: string[] = [];
    const summary = await drain(own, {
      upload: async (one) => {
        steps.push(`up ${one.name} ${sha256Of(one.bytes)}`);
        return `there/${one.name}`;
      },
      fire: async (_record, places) => {
        steps.push(`run with ${places.join(" ")}`);
        return completed();
      },
    });
    expect(summary).toMatchObject({ completed: 1, failed: 0 });
    expect(steps).toEqual([
      `up shot.png ${SHOT.sha256}`,
      `up plan.pdf ${PLAN.sha256}`,
      "run with there/shot.png there/plan.pdf",
    ]);
    expect(readdirSync(own.staged)).toEqual([]); // done: no copy is left
  });

  it("wait for the next try when the network drops, and the task did not start", async () => {
    const own = queue();
    own.push([SHOT, PLAN]);
    let uploads = 0;
    let runs = 0;
    const options = {
      upload: async (one: PreparedAttachment) => {
        uploads += 1;
        if (uploads === 2) throw new TypeError("fetch failed");
        return one.name;
      },
      fire: async () => {
        runs += 1;
        return completed();
      },
    };
    expect(await drain(own, options)).toMatchObject({ retrying: 1, failed: 0 });
    expect(runs).toBe(0);
    expect(own.store.load().records[0]).toMatchObject({
      status: "pending",
      attempt: { state: "not-started" },
    });
    expect(await drain(own, options, NOW + 60_000)).toMatchObject({ completed: 1 });
    expect(runs).toBe(1);
  });

  it("stay when the task failed, and an unknown start is never tried again", async () => {
    const own = queue();
    own.push([SHOT]);
    const options = {
      upload: async () => "there",
      fire: async (): Promise<SessionHandoffFireOutcome> => {
        throw new Error("lost");
      },
    };
    expect(await drain(own, options)).toMatchObject({ failed: 1, retrying: 0 });
    expect(own.store.load().records[0]).toMatchObject({ attempt: { state: "unknown" } });
    expect(readdirSync(own.staged)).toHaveLength(1);
  });

  it("do not run a task whose file is gone or was changed", async () => {
    for (const spoil of [
      (place: string) => rmSync(place),
      (place: string) => writeFileSync(place, "other"),
    ]) {
      const own = queue();
      own.push([SHOT]);
      const inside = path.join(own.staged, readdirSync(own.staged)[0]!);
      spoil(path.join(inside, readdirSync(inside)[0]!));
      let runs = 0;
      await drain(own, {
        upload: async () => "there",
        fire: async () => {
          runs += 1;
          return completed();
        },
      });
      expect(runs).toBe(0);
      expect(own.store.load().records[0]!.attempt?.detail).toContain("shot.png");
    }
  });

  it("change nothing for a task without files", async () => {
    const own = queue();
    const record = own.push([]);
    expect("attachments" in record).toBe(false);
    expect(existsSync(own.staged)).toBe(false);
    const seen: unknown[] = [];
    await drain(own, {
      upload: async () => "never",
      fire: async (one, places) => {
        seen.push(one.id, places);
        return completed();
      },
    });
    expect(seen).toEqual([record.id, []]);
  });

  it.runIf(posix)("are never written through a link that the project brought along", () => {
    const own = queue();
    const outside = folder("omega-handoff-outside-");
    mkdirSync(path.join(own.workspaceRoot, ".omega"), { mode: 0o700 });
    symlinkSync(outside, own.staged);
    expect(() => own.push([SHOT])).toThrow(/could not be kept/u);
    expect(readdirSync(outside)).toEqual([]);
  });

  it("have a limit together", () => {
    const own = queue();
    const many = Array.from({ length: 33 }, () => SHOT);
    expect(() => own.push(many)).toThrow(/33 files/u);
    expect(existsSync(own.staged)).toBe(false);
  });
});

describe("the seal of a handed over task with files", () => {
  const forgeries: readonly [string, (record: Record<string, any>) => void][] = [
    ["another content", (record) => (record.attachments.files[0].sha256 = PLAN.sha256)],
    ["another name", (record) => (record.attachments.files[0].name = "other.png")],
    ["another folder", (record) => (record.attachments.folder = "0".repeat(32))],
    ["one more file", (record) => record.attachments.files.push(record.attachments.files[0])],
    ["no files", (record) => delete record.attachments],
  ];
  it.each(forgeries)("breaks with %s, and nothing runs", async (_name, forge) => {
    const own = queue();
    own.push([SHOT]);
    own.change(forge);
    expect(own.store.load().chainOk).toBe(false);
    let runs = 0;
    await drain(own, { upload: async () => "there", fire: async () => (runs++, completed()) });
    expect(runs).toBe(0);
  });

  it("breaks when files are added to a task that had none", () => {
    const own = queue();
    own.push([]);
    const attachments = stageSessionHandoffAttachments(own.workspaceRoot, [SHOT]);
    own.change((record) => (record.attachments = attachments));
    expect(own.store.load().chainOk).toBe(false);
  });

  it("cannot be claimed by the words of the chat", () => {
    const own = queue();
    const sealed = own.push([SHOT]).transcriptDigest;
    own.push([], sealed);
    expect(own.store.load().chainOk).toBe(true);
  });

  it.each(["../../../etc", "a/b", "", 7, "0".repeat(31)])("refuses a folder named %j", (name) => {
    const own = queue();
    own.push([SHOT]);
    own.change((record) => (record.attachments.folder = name));
    expect(own.store.load().chainOk).toBe(false);
  });

  // An earlier release refuses the whole queue when a seal is not what it computes, and it knows nothing of files.
  it("is one that an earlier release accepts", () => {
    const own = queue();
    const record: SessionHandoffRecord = own.push([SHOT]);
    const key = Buffer.from(readFileSync(sessionHandoffKeyPath(own.env), "utf8").trim(), "hex");
    const asBefore = createHmac("sha256", key)
      .update(
        [
          "omega-session-handoff/v1",
          record.id,
          record.sessionId,
          record.projectId,
          record.instruction,
          record.target,
          "true",
          record.createdAt,
          "1",
          record.transcriptDigest,
          "",
          "genesis",
        ].join("\n"),
      )
      .digest("hex");
    expect(record.hash).toBe(asBefore);
  });
});
