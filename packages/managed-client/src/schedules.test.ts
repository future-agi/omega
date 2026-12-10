import { describe, expect, expectTypeOf, it, vi } from "vitest";

import { OmegaClient } from "./client.js";
import {
  OmegaSchedulesResource,
  SCHEDULES_CLIENT_SURFACE,
  type OmegaSchedule,
  type OmegaScheduleRunStatus,
  type OmegaScheduleWorkspaceAuthority
} from "./schedules.js";

const WORKSPACE_AUTHORITY: OmegaScheduleWorkspaceAuthority = {
  orgId: "org_1",
  workspaceId: "ws_1",
  role: "operator",
  roleSource: "membership",
  selection: "explicit"
};

const FIRED_AT = "2026-01-05T09:00:00.000Z";
const RUN_HASH = `sha256-${"a".repeat(64)}`;

function stubFetch(body: unknown = {}): typeof fetch {
  return vi.fn(async () =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" }
    })
  ) as unknown as typeof fetch;
}

function clientWith(body: unknown): OmegaClient {
  return new OmegaClient({
    apiKey: "k",
    baseUrl: "https://api.omega.test",
    fetch: stubFetch(body),
    maxRetries: 0
  });
}

function scheduleRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "sch_1",
    ownerAccountId: "acct_1",
    prompt: "Generate the weekly metrics deck",
    title: "Weekly metrics deck",
    cadence: { kind: "cron", expr: "0 9 * * 1", tz: "UTC" },
    enabled: true,
    createdAt: FIRED_AT,
    updatedAt: FIRED_AT,
    nextRunAt: "2026-01-12T09:00:00.000Z",
    runCount: 0,
    ...overrides
  };
}

function listEnvelope(...schedules: readonly Record<string, unknown>[]): Record<string, unknown> {
  return { schemaVersion: "omega-schedules/v1", schedules };
}

describe("OmegaSchedulesResource", () => {
  it("locks the exact six public scheduled-task routes", () => {
    expect(SCHEDULES_CLIENT_SURFACE.schedules).toEqual({
      create: { method: "POST", path: "/workspace/schedules" },
      list: { method: "GET", path: "/workspace/schedules" },
      get: { method: "GET", path: "/workspace/schedules/:id" },
      update: { method: "PATCH", path: "/workspace/schedules/:id" },
      remove: { method: "DELETE", path: "/workspace/schedules/:id" },
      run: { method: "POST", path: "/workspace/schedules/:id/run" }
    });
    expect(
      Object.getOwnPropertyNames(OmegaSchedulesResource.prototype).filter((name) => name !== "constructor").sort()
    ).toEqual(Object.keys(SCHEDULES_CLIENT_SURFACE.schedules).sort());
  });

  it("types the daemon's additive workspace authority block as optional on the schedule", () => {
    expectTypeOf<OmegaSchedule["workspace"]>().toEqualTypeOf<OmegaScheduleWorkspaceAuthority | undefined>();
    expectTypeOf<OmegaScheduleWorkspaceAuthority>().toEqualTypeOf<{
      readonly orgId: string;
      readonly workspaceId: string;
      readonly role: string;
      readonly roleSource: string;
      readonly selection: string;
    }>();
  });

  it("accepts schedule records carrying a well-formed workspace authority block on every surface", async () => {
    const withWorkspace = scheduleRecord({ workspace: WORKSPACE_AUTHORITY });

    const listed = await clientWith(listEnvelope(withWorkspace)).schedules.list();
    expect(listed.schedules[0]?.workspace).toEqual(WORKSPACE_AUTHORITY);

    const detail = await clientWith({ schemaVersion: "omega-schedules/v1", schedule: withWorkspace, runs: [] }).schedules.get("sch_1");
    expect(detail.schedule.workspace).toEqual(WORKSPACE_AUTHORITY);

    const created = await clientWith({ schemaVersion: "omega-schedules/v1", schedule: withWorkspace, duplicate: false }).schedules.create({
      prompt: "Generate the weekly metrics deck",
      cadence: "weekly"
    });
    expect(created.schedule.workspace).toEqual(WORKSPACE_AUTHORITY);

    const fired = scheduleRecord({
      workspace: WORKSPACE_AUTHORITY,
      runCount: 1,
      lastRunAt: FIRED_AT,
      lastRunStatus: "fired"
    });
    const ran = await clientWith({
      schemaVersion: "omega-schedules/v1",
      schedule: fired,
      run: {
        id: "run_1",
        scheduleId: "sch_1",
        firedAt: FIRED_AT,
        status: "fired",
        conversationId: "conv_1",
        deliverables: [],
        receipt: { hash: RUN_HASH, seq: 1, recordedAt: FIRED_AT }
      },
      duplicate: false
    }).schedules.run("sch_1");
    expect(ran.schedule.workspace).toEqual(WORKSPACE_AUTHORITY);
  });

  it("accepts legacy schedule records without the workspace authority block", async () => {
    const listed = await clientWith(listEnvelope(scheduleRecord())).schedules.list();
    expect(listed.schedules[0]?.workspace).toBeUndefined();
  });

  const BAD_WORKSPACE_BLOCKS: readonly { readonly name: string; readonly block: unknown; readonly message: string }[] = [
    {
      name: "a torn block missing a required key",
      block: { orgId: "org_1", workspaceId: "ws_1", role: "operator", roleSource: "membership" },
      message: "workspace.selection must be a non-empty string"
    },
    {
      name: "a mistyped block field",
      block: { ...WORKSPACE_AUTHORITY, role: 7 },
      message: "workspace.role must be a non-empty string"
    },
    {
      name: "a block with an empty-string field",
      block: { ...WORKSPACE_AUTHORITY, orgId: "" },
      message: "workspace.orgId must be a non-empty string"
    },
    {
      name: "a block carrying an extra key",
      block: { ...WORKSPACE_AUTHORITY, teamId: "team_9" },
      message: "workspace.teamId is not part of the schedule contract"
    },
    {
      name: "a non-object block",
      block: "ws_1",
      message: "workspace must be an object"
    },
    {
      name: "a null block",
      block: null,
      message: "workspace must be an object"
    }
  ];

  for (const { name, block, message } of BAD_WORKSPACE_BLOCKS) {
    it(`rejects ${name} with the whole schedule record`, async () => {
      const omega = clientWith(listEnvelope(scheduleRecord({ workspace: block })));
      await expect(omega.schedules.list()).rejects.toThrow(message);
    });
  }

  it("still rejects genuinely malformed schedule records", async () => {
    const withUnknownKey = clientWith(listEnvelope(scheduleRecord({ workspace: WORKSPACE_AUTHORITY, bogus: true })));
    await expect(withUnknownKey.schedules.list()).rejects.toThrow("bogus is not part of the schedule contract");

    const withEmptyPrompt = clientWith(listEnvelope(scheduleRecord({ workspace: WORKSPACE_AUTHORITY, prompt: "" })));
    await expect(withEmptyPrompt.schedules.list()).rejects.toThrow("prompt must be a non-empty string");

    const withBrokenCadence = clientWith(listEnvelope(scheduleRecord({ cadence: { kind: "cron", expr: "0 9 * *" } })));
    await expect(withBrokenCadence.schedules.list()).rejects.toThrow("five-field cron expression");
  });
});


it("accepts a canceled schedule outcome without changing the firing receipt and refuses unknown statuses", async () => {
  expectTypeOf<OmegaScheduleRunStatus>().toEqualTypeOf<"fired" | "skipped" | "error" | "canceled">();
  const run = { id: "run_cancel", scheduleId: "sch_1", firedAt: FIRED_AT, status: "canceled", note: "Run canceled. Why: Canceled by user.", deliverables: [], receipt: { hash: RUN_HASH, seq: 1, recordedAt: FIRED_AT } };
  const schedule = scheduleRecord({ runCount: 1, lastRunAt: FIRED_AT, lastRunStatus: "canceled" });
  const client = clientWith({ schemaVersion: "omega-schedules/v1", schedule, runs: [run] });
  await expect(client.schedules.get("sch_1")).resolves.toMatchObject({ schedule: { lastRunStatus: "canceled" }, runs: [run] });
  const invalid = clientWith({ schemaVersion: "omega-schedules/v1", schedule: { ...schedule, lastRunStatus: "interrupted" }, runs: [{ ...run, status: "interrupted" }] });
  await expect(invalid.schedules.get("sch_1")).rejects.toThrow();
});
