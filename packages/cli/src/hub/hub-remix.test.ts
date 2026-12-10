// A registry remix, end to end against a real node:http registry on loopback (SPEC §6.3, §12.2):
// `omega hub new <id> --from hub:p/n@v` writes a remix of the verified approved bundle with
// `remix_of: "p/n@v"`; `omega hub publish` refuses it until the summary says what it does, then the
// real local rules (R1-R15, no stub) pass and it is uploaded; a remix of a removed, blocklisted or
// unapproved version is neither written nor uploaded.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { readBundle } from "@omega/hub";
import { afterEach, describe, expect, it } from "vitest";
import { hubCommand } from "./hub-command.js";
import { captureIo, tempHub } from "./hub-test-support.js";
import { FakeRegistry, TEST_TOKEN } from "./registry/registry-test-server.js";
import { makeWritable } from "./registry/verify.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup() {
  const registry = await new FakeRegistry().start();
  cleanups.push(() => registry.close());
  const hub = tempHub(["first-agent"]);
  const xdg = mkdtempSync(path.join(os.tmpdir(), "omega-hub-xdg-"));
  cleanups.push(() => {
    makeWritable(xdg);
    rmSync(xdg, { recursive: true, force: true });
    hub.cleanup();
  });
  const entryDir = path.join(hub.hubDir, "first-agent");
  const manifestPath = path.join(entryDir, "omega.hub.json");
  writeFileSync(manifestPath, `${JSON.stringify({ ...JSON.parse(readFileSync(manifestPath, "utf8")), version: "1.0.0" }, null, 2)}\n`);
  registry.approve(entryDir);
  const tokenFile = path.join(xdg, "token");
  writeFileSync(tokenFile, `${TEST_TOKEN}\n`, { mode: 0o600 });
  const env = { XDG_CONFIG_HOME: path.join(xdg, "config"), XDG_CACHE_HOME: path.join(xdg, "cache"), OMEGA_HUB_REGISTRY: registry.url };
  return { registry, hub, env, tokenFile };
}

const SUMMARY = "Derived from future-agi/first-agent. Answers questions from a CSV file instead of calling a weather tool.";

describe("a registry remix", () => {
  it("new --from hub: writes the remix of the approved version; publish refuses the placeholder, then the real local rules pass and it is uploaded", async () => {
    const { registry, hub, env, tokenFile } = await setup();
    const made = captureIo({ cwd: hub.work, env });
    expect(await hubCommand(["new", "csv-answers", "--from", "hub:future-agi/first-agent@1.0.0", "--author", "octocat"], made.io)).toBe(0);
    const dir = path.join(hub.work, "csv-answers");
    expect(made.text()).toContain(`Wrote 7 files to ${dir}: a remix of hub:future-agi/first-agent@1.0.0 (verified copy), with remix_of "future-agi/first-agent@1.0.0".`);
    expect(made.text()).toContain("  omega hub publish csv-answers\n");
    const manifestPath = path.join(dir, "omega.hub.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    expect(manifest).toMatchObject({ id: "csv-answers", remix_of: "future-agi/first-agent@1.0.0", version: "1.0.0", author: { github: "octocat", kind: "community" } });
    expect(manifest.disclosure.summary).toBe("Derived from future-agi/first-agent. Say what this remix does differently.");
    expect(manifest.disclosure.shell).toBe("None.");
    expect(existsSync(path.join(dir, "demo.cast"))).toBe(false);

    const placeholder = captureIo({ cwd: hub.work, env });
    expect(await hubCommand(["publish", dir, "--token-file", tokenFile], placeholder.io)).toBe(1);
    expect(placeholder.text()).toContain('`disclosure.summary` still says "Say what this remix does differently."');
    expect(registry.submissions.size).toBe(0);

    writeFileSync(manifestPath, `${JSON.stringify({ ...manifest, disclosure: { ...manifest.disclosure, summary: SUMMARY.replace("Derived from future-agi/first-agent. ", "") } }, null, 2)}\n`);
    const underived = captureIo({ cwd: hub.work, env });
    expect(await hubCommand(["publish", dir, "--token-file", tokenFile], underived.io)).toBe(1);
    expect(underived.text()).toContain('a remix\'s `disclosure.summary` starts with "Derived from future-agi/first-agent."');

    writeFileSync(manifestPath, `${JSON.stringify({ ...manifest, disclosure: { ...manifest.disclosure, summary: SUMMARY } }, null, 2)}\n`);
    const recorded = captureIo({ cwd: hub.work, env: { ...env, OMEGA_HUB_DIR: hub.work } });
    expect(await hubCommand(["check", "csv-answers", "--record"], recorded.io)).toBe(0);
    const published = captureIo({ cwd: hub.work, env });
    expect(await hubCommand(["publish", dir, "--token-file", tokenFile], published.io)).toBe(0);
    expect(published.text()).toContain("PASS csv-answers (R1-R15)");
    expect(published.text()).toContain("Remix of hub:future-agi/first-agent@1.0.0: an approved version, not on the blocklist.");
    const [submission] = [...registry.submissions.values()];
    expect(submission?.fields).toMatchObject({ name: "csv-answers", version: "1.0.0", channel: "cli", publisher: "future-agi" });
    const uploaded = JSON.parse((readBundle(submission?.bundle as Buffer).entry.get("omega.hub.json") as Buffer).toString("utf8"));
    expect(uploaded).toMatchObject({ remix_of: "future-agi/first-agent@1.0.0", disclosure: { summary: SUMMARY } });
  }, 120_000);

  it("does not upload a remix of a version that is removed, blocklisted, yanked or was never approved", async () => {
    const { registry, hub, env, tokenFile } = await setup();
    expect(await hubCommand(["new", "csv-answers", "--from", "hub:future-agi/first-agent", "--author", "octocat"], captureIo({ cwd: hub.work, env }).io)).toBe(0);
    const dir = path.join(hub.work, "csv-answers");
    const manifestPath = path.join(dir, "omega.hub.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    expect(manifest.remix_of).toBe("future-agi/first-agent@1.0.0");
    const write = (remixOf: string) => writeFileSync(manifestPath, `${JSON.stringify({ ...manifest, remix_of: remixOf, disclosure: { ...manifest.disclosure, summary: SUMMARY } }, null, 2)}\n`);
    const publish = async () => {
      const io = captureIo({ cwd: hub.work, env, publishCheck: async () => 0 });
      const code = await hubCommand(["publish", dir, "--token-file", tokenFile], io.io);
      return { code, text: io.text() };
    };

    write("future-agi/first-agent@1.0.9");
    const unapproved = await publish();
    expect(unapproved.code).toBe(1);
    expect(unapproved.text).toContain("Not published: remix_of names hub:future-agi/first-agent@1.0.9: hub:future-agi/first-agent@1.0.9 is not an approved version on the Hub");

    write("future-agi/first-agent@1.0.0");
    (registry.versions.get("future-agi/first-agent@1.0.0") as { status: string }).status = "yanked";
    const yanked = await publish();
    expect(yanked.code).toBe(1);
    expect(yanked.text).toContain("Not published: remix_of names hub:future-agi/first-agent@1.0.0, which is yanked. Remix an approved version that is not yanked.");
    (registry.versions.get("future-agi/first-agent@1.0.0") as { status: string }).status = "approved";

    const approved = registry.versions.get("future-agi/first-agent@1.0.0");
    registry.blocklist.digests.push({ digest: approved?.digest ?? null, bundleSha256: null, category: "security issue", at: "2026-10-14" });
    const blocked = await publish();
    expect(blocked.code).toBe(1);
    expect(blocked.text).toContain("whose files are on the Hub blocklist (security issue, 2026-10-14)");
    registry.blocklist.digests.length = 0;

    registry.remove("future-agi/first-agent", "breaks Hub rules");
    const removed = await publish();
    expect(removed.code).toBe(1);
    expect(removed.text).toContain("Not published: remix_of names hub:future-agi/first-agent@1.0.0, which was removed from the Omega Hub (breaks Hub rules, 2026-10-14).");
    expect(registry.submissions.size).toBe(0);

    const again = captureIo({ cwd: hub.work, env });
    expect(await hubCommand(["new", "another-remix", "--from", "hub:future-agi/first-agent@1.0.0"], again.io)).toBe(1);
    expect(again.text()).toContain("Removed from the Omega Hub: hub:future-agi/first-agent (breaks Hub rules, 2026-10-14; it matches the blocklist by reference). Nothing was written.");
    expect(existsSync(path.join(hub.work, "another-remix"))).toBe(false);
  });
});
