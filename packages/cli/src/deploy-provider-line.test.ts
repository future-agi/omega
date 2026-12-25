import { expect, it, vi } from "vitest";

const logs = vi.hoisted(() => ({ lines: [] as string[], fails: false }));
vi.mock("@omega/agent-server", () => ({
  localDockerLogs: async function* () {
    if (logs.fails) throw new Error("no docker");
    for (const line of logs.lines) yield { kind: "line", stream: "stderr", line };
    yield { kind: "end", reason: "complete" };
  },
}));
const { deployedProviderLine } = await import("./deploy-provider-line.js");

const LINE =
  "omega serve: the list of allowed providers in /etc/omega/managed-settings.json does not name openai. This server does not go by that list. To keep a provider out, give the server no key for it.";

it("repeats what the new server says about the managed list, and nothing else of its log", async () => {
  logs.lines = ["2026-12-24T21:00:00.000000000Z Omega agent server: demo, 1 entry"];
  expect(await deployedProviderLine("/project", "demo")).toBeUndefined();
  logs.lines.push(`2026-12-24T21:00:01.000000000Z ${LINE}`, "2026-12-24T21:00:02Z more");
  expect(await deployedProviderLine("/project", "demo")).toBe(LINE);
  logs.lines = [`2026-12-24T21:00:01Z ${LINE}\u001b[31m`];
  expect(await deployedProviderLine("/project", "demo")).toBeUndefined();
});

it("does not fail a deploy when the log cannot be read", async () => {
  logs.fails = true;
  expect(await deployedProviderLine("/project", "demo")).toBeUndefined();
});
