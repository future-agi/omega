// `omega hub index` writes the catalog; the dispatcher refuses what it does not know.
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hubCommand, parseHubArgs } from "./hub-command.js";
import { captureIo, tempHub } from "./hub-test-support.js";

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

describe("omega hub", () => {
  it("index writes the omega-hub-catalog/v1 catalog at the commit given", async () => {
    const hub = tempHub(["cafe-chat-page", "omega-coding-skills"]);
    cleanups.push(hub.cleanup);
    const { io, text } = captureIo({ cwd: hub.work, env: { OMEGA_HUB_DIR: hub.hubDir } });
    expect(await hubCommand(["index", "--out", "out/catalog.json", "--commit", "f".repeat(40)], io)).toBe(0);
    const catalog = JSON.parse(readFileSync(path.join(hub.work, "out", "catalog.json"), "utf8"));
    expect(catalog).toMatchObject({ schema: "omega-hub-catalog/v1", repo: "future-agi/omega", commit: "f".repeat(40) });
    expect(catalog.entries.map((entry: { id: string }) => entry.id)).toEqual(["cafe-chat-page", "omega-coding-skills"]);
    expect(text()).toContain("Wrote the catalog of 2 entries");
  });

  it("refuses an unknown subcommand and a flag without its value", async () => {
    const unknown = captureIo();
    expect(await hubCommand(["frobnicate"], unknown.io)).toBe(2);
    expect(unknown.text()).toContain("Unknown subcommand 'frobnicate'");
    const missing = captureIo();
    expect(await hubCommand(["index", "--out"], missing.io)).toBe(2);
  });

  it("parses values, booleans, inline values and passthrough arguments", () => {
    const parsed = parseHubArgs(["cafe", "--live=openai:gpt-4o-mini", "--yes", "--", "--serve"], ["--live", "--yes"]);
    expect(parsed.positional).toEqual(["cafe"]);
    expect(parsed.values.get("--live")).toBe("openai:gpt-4o-mini");
    expect(parsed.flags.has("--yes")).toBe(true);
    expect(parsed.passthrough).toEqual(["--serve"]);
  });
});
