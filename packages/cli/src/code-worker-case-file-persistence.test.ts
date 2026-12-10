import { describe, expect, it } from "vitest";
import {
  type OmegaCodeAgentSession,
  type OmegaDelegatedWorkArtifactRecord
} from "@omega/core";
import {
  codeWorkerBriefCaseFileRecordIdFromArgs,
  codeWorkerBriefCaseFileRecordInput,
  maybeSaveCodeWorkerBriefCaseFileRecord,
  shouldSaveCodeWorkerBriefCaseFileRecord
} from "./code-worker-case-file-persistence.js";

describe("code-worker case-file persistence", () => {
  it("builds brief case-file record inputs", () => {
    const caseFile = codeAgentSession();
    const input = codeWorkerBriefCaseFileRecordInput({
      args: [
        "--case-record-id",
        "case-record",
        "--case-file-source",
        "omega-cli:test-brief",
        "--case-file-tag",
        "handoff",
        "--case-file-tag",
        " handoff ",
        "--case-file-tag",
        "operator"
      ],
      caseFile,
      sessionId: "session-1",
      transport: "server",
      serverUrl: "http://omega.server"
    });

    expect(input).toMatchObject({
      id: "case-record",
      artifact: caseFile,
      source: "omega-cli:test-brief",
      tags: ["code-agent-session", "code-worker", "continuity-brief", "session-1", "handoff", "operator"],
      metadata: {
        source: "omega-cli",
        surface: "code-worker-brief",
        sessionId: "session-1",
        transport: "server",
        serverUrl: "http://omega.server"
      }
    });
  });

  it("treats missing brief case-file values as defaults", () => {
    const input = codeWorkerBriefCaseFileRecordInput({
      args: [
        "--case-file-record-id",
        "--case-file-source",
        "--case-file-tag",
        "",
        "--case-file-tag",
        "--json"
      ],
      caseFile: codeAgentSession(),
      sessionId: "session-1",
      transport: "file"
    });

    expect(input).not.toHaveProperty("id");
    expect(input.source).toBe("omega-cli:code-worker-brief");
    expect(input.tags).toEqual(["code-agent-session", "code-worker", "continuity-brief", "session-1"]);
    expect(input.metadata).toEqual({
      source: "omega-cli",
      surface: "code-worker-brief",
      sessionId: "session-1",
      transport: "file"
    });
  });

  it("selects brief case-file save policy from flags and record aliases", () => {
    expect(shouldSaveCodeWorkerBriefCaseFileRecord([])).toBe(false);
    expect(shouldSaveCodeWorkerBriefCaseFileRecord(["--save-case-file"])).toBe(true);
    expect(shouldSaveCodeWorkerBriefCaseFileRecord(["--case-file-record-id", "case-record"])).toBe(true);
    expect(shouldSaveCodeWorkerBriefCaseFileRecord(["--case-record-id", "case-record"])).toBe(true);
    expect(shouldSaveCodeWorkerBriefCaseFileRecord(["--session-record-id", "case-record"])).toBe(true);
    expect(shouldSaveCodeWorkerBriefCaseFileRecord(["--case-file-record-id", "--json"])).toBe(false);
    expect(codeWorkerBriefCaseFileRecordIdFromArgs(["--case-file-record-id", "case-record"])).toBe("case-record");
  });

  it("skips brief case-file saves when disabled", async () => {
    await expect(maybeSaveCodeWorkerBriefCaseFileRecord({
      saveCaseFileRecord: false,
      saveRecord: async () => {
        throw new Error("saveRecord should not be called");
      },
      args: [],
      caseFile: codeAgentSession(),
      sessionId: "session-1",
      transport: "file"
    })).resolves.toBeUndefined();
  });

  it("saves brief case-file records through the injected saver", async () => {
    let savedInput: unknown;
    const record = await maybeSaveCodeWorkerBriefCaseFileRecord({
      saveCaseFileRecord: true,
      saveRecord: async (input) => {
        savedInput = input;
        return delegatedRecord({
          id: input.id ?? "saved-case-record",
          kind: "code_agent_session",
          status: "ready",
          artifact: input.artifact,
          ...(input.source !== undefined ? { source: input.source } : {}),
          ...(input.tags !== undefined ? { tags: input.tags } : {}),
          ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
        });
      },
      args: ["--case-file-record-id", "saved-case-record", "--case-file-tag", "saved"],
      caseFile: codeAgentSession(),
      sessionId: "session-1",
      transport: "file"
    });

    expect(savedInput).toMatchObject({
      id: "saved-case-record",
      tags: expect.arrayContaining(["saved"]),
      metadata: expect.objectContaining({
        sessionId: "session-1",
        transport: "file"
      })
    });
    expect(record).toMatchObject({
      id: "saved-case-record",
      kind: "code_agent_session"
    });
  });
});

function codeAgentSession(): OmegaCodeAgentSession {
  return {
    protocol: "omega-code-agent-session/v0",
    caseFileId: "case-file-1",
    status: "ready",
    sessionId: "session-1"
  } as unknown as OmegaCodeAgentSession;
}

function delegatedRecord(input: {
  readonly id: string;
  readonly kind: string;
  readonly status: string;
  readonly artifact: unknown;
  readonly source?: string | undefined;
  readonly tags?: readonly string[] | undefined;
  readonly metadata?: unknown;
}): OmegaDelegatedWorkArtifactRecord {
  return {
    id: input.id,
    artifactId: `${input.id}-artifact`,
    protocol: "omega-test-artifact/v0",
    kind: input.kind,
    status: input.status,
    createdAt: "2026-06-05T00:00:00.000Z",
    artifactCreatedAt: "2026-06-05T00:00:00.000Z",
    fingerprint: `${input.id}-fingerprint`,
    source: input.source,
    tags: input.tags ?? [],
    summary: {},
    metadata: input.metadata,
    artifact: input.artifact
  } as unknown as OmegaDelegatedWorkArtifactRecord;
}
