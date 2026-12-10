// `omega hub list`, `search` and `show` against the repository's own entries.
import { afterAll, describe, expect, it } from "vitest";
import { hubCommand } from "./hub-command.js";
import { captureIo as baseIo, tempHub } from "./hub-test-support.js";

// The tests read a fixed two-entry hub, so they hold on any branch whatever else hub/ contains.
const fixture = tempHub(["cafe-chat-page", "omega-coding-skills"]);
const captureIo = (extra: Parameters<typeof baseIo>[0] = {}) => baseIo({ ...extra, env: { ...(extra.env ?? {}), OMEGA_HUB_DIR: fixture.hubDir } });
afterAll(fixture.cleanup);

describe("omega hub list / search / show", () => {
  it("lists every entry with what runs when no key is set", async () => {
    const { io, text } = captureIo();
    expect(await hubCommand(["list", "--local"], io)).toBe(0);
    expect(text()).toMatch(/^ID\s+KIND\s+TITLE\s+NO KEY\s+LIVE MODELS/);
    expect(text()).toMatch(/cafe-chat-page\s+app\s+A café chat page\s+scripted model\s+openai:gpt-4o-mini/);
    expect(text()).toMatch(/omega-coding-skills\s+skill/);
  });

  it("filters by kind and by needing no key at all, and prints JSON", async () => {
    const skills = captureIo();
    await hubCommand(["list", "--local", "--kind", "skill"], skills.io);
    expect(skills.text()).toContain("omega-coding-skills");
    expect(skills.text()).not.toContain("cafe-chat-page");
    const keyless = captureIo();
    await hubCommand(["list", "--local", "--keyless", "--json"], keyless.io);
    const listed = JSON.parse(keyless.text());
    expect(listed.schema).toBe("omega-hub-list/v1");
    expect(listed.entries.map((entry: { id: string }) => entry.id)).toEqual(["omega-coding-skills"]);
  });

  it("searches title, tags and tagline", async () => {
    const { io, text } = captureIo();
    expect(await hubCommand(["search", "menu", "web", "--local"], io)).toBe(0);
    expect(text()).toContain("cafe-chat-page");
    expect(text()).not.toContain("omega-coding-skills");
  });

  it("shows an entry: files, packages, key names and the commands, never a key value", async () => {
    const { io, text } = captureIo({ env: { OPENAI_API_KEY: "sk-test-should-never-print-0001" } });
    expect(await hubCommand(["show", "cafe-chat-page"], io)).toBe(0);
    expect(text()).toContain("Uses: @omega/core, @omega/core/testing");
    expect(text()).toContain("OPENAI_API_KEY  live");
    expect(text()).toContain("omega hub add cafe-chat-page");
    expect(text()).toContain("omega hub run cafe-chat-page --live openai:gpt-4o-mini");
    expect(text()).not.toContain("sk-test-should-never-print");
  });

  it("exits 3 for an id that is not in the hub", async () => {
    const { io, text } = captureIo();
    expect(await hubCommand(["show", "no-such-entry"], io)).toBe(3);
    expect(text()).toContain('No hub entry "no-such-entry"');
  });

  it("refuses unknown flags and prints usage for help", async () => {
    const bad = captureIo();
    expect(await hubCommand(["list", "--local", "--colour"], bad.io)).toBe(2);
    expect(bad.text()).toContain("unknown flag --colour");
    const help = captureIo();
    expect(await hubCommand(["--help"], help.io)).toBe(0);
    expect(help.text()).toContain("omega hub check [ids...]");
  });
});
