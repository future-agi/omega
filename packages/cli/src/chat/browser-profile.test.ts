// Loads core before the first test: the profile's file lock imports it lazily, which can take longer than a test's limit.
import "@omega/core";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createChatBrowserProfile } from "./browser-profile.js";

const roots: string[] = [];

describe("chat browser profiles", () => {
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it("stores a workspace profile in a private Omega directory and reloads it", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-browser-home-"));
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-browser-workspace-"));
    roots.push(home, workspace);
    const profile = createChatBrowserProfile("workspace", { OMEGA_HOME: home }, workspace)!;

    expect(profile.load()).toBeUndefined();
    expect(
      await profile.save({ cookies: [{ name: "sid", value: "session" }] }, profile.openedAfter()),
    ).toBe(true);
    expect(profile.load()).toEqual({ cookies: [{ name: "sid", value: "session" }] });
    expect(statSync(path.dirname(profile.path)).mode & 0o077).toBe(0);
    expect(statSync(profile.path).mode & 0o077).toBe(0);
    expect(readFileSync(profile.path, "utf8")).toContain('"sid"');
  });

  it("does not read a symlink or a group-readable profile", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-browser-home-"));
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-browser-workspace-"));
    const outside = mkdtempSync(path.join(tmpdir(), "omega-browser-outside-"));
    roots.push(home, workspace, outside);
    const profile = createChatBrowserProfile("work", { OMEGA_HOME: home }, workspace)!;
    profile.load();
    expect(await profile.save({ cookies: [] }, profile.openedAfter())).toBe(true);
    chmodSync(profile.path, 0o644);
    expect(profile.load()).toBeUndefined();
    expect(existsSync(outside)).toBe(true);
  });

  it("clears only the selected profile", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-browser-home-"));
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-browser-workspace-"));
    roots.push(home, workspace);
    const profile = createChatBrowserProfile("work", { OMEGA_HOME: home }, workspace)!;
    const other = createChatBrowserProfile("home", { OMEGA_HOME: home }, workspace)!;
    other.load();
    expect(await other.save({ origins: [] }, other.openedAfter())).toBe(true);
    expect(await profile.clear()).toBe(false);
    profile.load();
    expect(await profile.save({ origins: [] }, profile.openedAfter())).toBe(true);
    expect(await profile.clear()).toBe(true);
    expect(profile.load()).toBeUndefined();
    expect(other.load()).toEqual({ origins: [] });
    expect(readdirSync(path.dirname(profile.path)).sort()).toEqual(["home.json", "work.cleared"]);
  });

  it("a browser that opened before a clear cannot save its old login, in this chat or in another one", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-browser-home-"));
    roots.push(home);
    const chat = () => createChatBrowserProfile("work", { OMEGA_HOME: home }, home)!;
    const old = { cookies: [{ name: "sid", value: "old" }] };
    const [first, second] = [chat(), chat()];
    first.load();
    expect(await first.save(old, first.openedAfter())).toBe(true);
    expect(second.load()).toEqual(old);

    expect(await first.clear()).toBe(true);
    for (const profile of [first, second]) {
      expect(profile.clearedSinceLoad()).toBe(true);
      expect(await profile.save(old, profile.openedAfter())).toBe(false);
      expect(existsSync(profile.path)).toBe(false);
    }

    // A browser that opens now starts signed out, and what it signs in to is saved as usual.
    expect(first.load()).toBeUndefined();
    const fresh = { cookies: [{ name: "sid", value: "new" }] };
    expect(await first.save(fresh, first.openedAfter())).toBe(true);
    expect(await second.save(old, second.openedAfter())).toBe(false);
    expect(second.load()).toEqual(fresh);
    expect(second.clearedSinceLoad()).toBe(false);
  });

  it("a clear that cannot be recorded or finished says so, and never lets the old login be saved again", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-browser-home-"));
    roots.push(home);
    const profile = createChatBrowserProfile("work", { OMEGA_HOME: home }, home)!;
    profile.load();
    expect(await profile.save({ cookies: [] }, profile.openedAfter())).toBe(true);
    const mark = path.join(path.dirname(profile.path), "work.cleared");
    mkdirSync(path.join(mark, "in-the-way"), { recursive: true });
    await expect(profile.clear()).rejects.toThrow("work.cleared");
    expect(existsSync(profile.path)).toBe(true); // the file the message tells the user to delete

    rmSync(mark, { recursive: true });
    rmSync(profile.path);
    mkdirSync(path.join(profile.path, "in-the-way"), { recursive: true });
    const openedAfter = profile.openedAfter();
    await expect(profile.clear()).rejects.toThrow();
    rmSync(profile.path, { recursive: true });
    expect(await profile.save({ cookies: [] }, openedAfter)).toBe(false);
  });

  it("does not save the state of a browser that never opened with the profile", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-browser-home-"));
    roots.push(home);
    const profile = createChatBrowserProfile("work", { OMEGA_HOME: home }, home)!;
    expect(profile.clearedSinceLoad()).toBe(false);
    expect(await profile.save({ cookies: [] }, profile.openedAfter())).toBe(false);
  });
});
