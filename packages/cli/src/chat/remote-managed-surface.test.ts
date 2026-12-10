import { describe, expect, it } from "vitest";
import { createRemoteManagedSlashCommands } from "./remote-managed-surface.js";
import { createRetryStartSlashCommand } from "./retry-start-surface.js";

function capture(): { readonly io: { stdout: { write(value: string): boolean } }; readonly text: () => string } {
  const chunks: string[] = [];
  return {
    io: { stdout: { write(value: string): boolean { chunks.push(value); return true; } } },
    text: () => chunks.join("")
  };
}

describe("remote-managed slash surfaces (OMEGA-QA-041)", () => {
  it("registers the two names the catalog advertises, so neither is an unknown command", () => {
    const out = capture();
    const names = createRemoteManagedSlashCommands({ io: out.io, json: false }).map((c) => c.name);
    expect(names).toEqual(["/connectors", "/webhooks"]);
  });

  it("says the command is real, which mode reaches it, and that nothing local was read", async () => {
    const out = capture();
    const [connectors] = createRemoteManagedSlashCommands({ io: out.io, json: false });
    await connectors!.run("/connectors", undefined as never);

    const text = out.text();
    expect(text).toContain("/connectors — not available in a local session");
    expect(text).toContain("omega chat --workspace-transport daemon --workspace-server <url>");
    expect(text).toContain("omega os connectors");
    expect(text).toContain("Nothing local was read or changed.");
    // It must not claim to have inspected anything.
    expect(text).not.toMatch(/connectors?:\s*\d/u);
  });

  it("does not invent a terminal route for /webhooks, which has no os verb", async () => {
    const out = capture();
    const webhooks = createRemoteManagedSlashCommands({ io: out.io, json: false })[1]!;
    await webhooks.run("/webhooks", undefined as never);

    expect(out.text()).toContain("/webhooks — not available in a local session");
    expect(out.text()).not.toContain("From a terminal:");
  });

  it("reports the same facts in --json", async () => {
    const out = capture();
    const [connectors] = createRemoteManagedSlashCommands({ io: out.io, json: false });
    await connectors!.run("/connectors --json", undefined as never);

    const parsed = JSON.parse(out.text()) as { remoteManaged: Record<string, unknown> };
    expect(parsed.remoteManaged).toMatchObject({
      command: "/connectors",
      available: false,
      mode: "local",
      requiresMode: "managed-workspace",
      readsLocalState: false,
      modelTurn: false
    });
  });
});

describe("/retry-start outside the remediation shell (OMEGA-QA-048)", () => {
  it("explains that startup already succeeded instead of pretending to retry", async () => {
    const out = capture();
    const command = createRetryStartSlashCommand({ io: out.io, json: false });
    expect(command.name).toBe("/retry-start");
    expect(command.aliases).toEqual(["/restart-chat"]);

    await command.run("/retry-start", undefined as never);
    const text = out.text();
    expect(text).toContain("Startup already succeeded — nothing to retry.");
    expect(text).toContain("/status");
    // It must not claim to have re-run startup resolution.
    expect(text).not.toMatch(/retrying|re-?running startup/iu);
  });

  it("reports retried:false in --json", async () => {
    const out = capture();
    await createRetryStartSlashCommand({ io: out.io, json: false }).run("/retry-start --json", undefined as never);
    const parsed = JSON.parse(out.text()) as { retryStart: Record<string, unknown> };
    expect(parsed.retryStart).toMatchObject({ startupResolved: true, retried: false, modelTurn: false });
  });
});
