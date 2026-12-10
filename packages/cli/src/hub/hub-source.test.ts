// The github source: a codeload tarball read by the minimal tar reader, safely.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { extractHub, parseGithubFrom, readTar, resolveSource, safeMemberPath } from "./hub-source.js";
import { findCheckout, type HubCheckout } from "./hub-runner.js";
import { REPO_ROOT, tarGz } from "./hub-test-support.js";
import { gunzipSync } from "node:zlib";

const checkout = findCheckout({}, REPO_ROOT) as HubCheckout;

describe("hub sources", () => {
  it("reads members and the commit from a git-archive style tarball", () => {
    const { entries, comment } = readTar(gunzipSync(tarGz([{ path: "omega-abc/hub/x/omega.hub.json", content: "{}" }], "d".repeat(40))));
    expect(comment).toBe("d".repeat(40));
    expect(entries.map((entry) => entry.path)).toEqual(["omega-abc/hub/x/omega.hub.json"]);
  });

  it("keeps only hub/** and the source folders entries name", () => {
    const into = mkdtempSync(path.join(os.tmpdir(), "omega-hub-extract-"));
    try {
      const tar = tarGz([
        { path: "omega-abc/hub/skills-entry/omega.hub.json", content: JSON.stringify({ source: "skills" }) },
        { path: "omega-abc/skills/one/SKILL.md", content: "---\nname: one\n---\n" },
        { path: "omega-abc/packages/core/src/index.ts", content: "export {};" }
      ]);
      expect(extractHub(tar, into).commit).toBe("c".repeat(40));
      expect(readFileSync(path.join(into, "skills", "one", "SKILL.md"), "utf8")).toContain("name: one");
      expect(existsSync(path.join(into, "packages"))).toBe(false);
    } finally {
      rmSync(into, { recursive: true, force: true });
    }
  });

  it("refuses absolute paths, .. and links", () => {
    expect(safeMemberPath("/etc/passwd")).toBeNull();
    expect(safeMemberPath("omega/../../x")).toBeNull();
    expect(safeMemberPath("omega/hub/./x")).toBe("omega/hub/x");
    const into = mkdtempSync(path.join(os.tmpdir(), "omega-hub-extract-"));
    try {
      expect(() => extractHub(tarGz([{ path: "omega-abc/../evil", content: "x" }]), into)).toThrow(/unsafe path/);
      expect(() => extractHub(tarGz([{ path: "omega-abc/hub/x/link", type: "symlink" }]), into)).toThrow(/link/);
    } finally {
      rmSync(into, { recursive: true, force: true });
    }
  });

  it("parses github:<owner>/<repo>@<ref> and says when the repository is not public", async () => {
    expect(parseGithubFrom("github:future-agi/omega@v1.0.0")).toEqual({ owner: "future-agi", repo: "omega", ref: "v1.0.0" });
    expect(parseGithubFrom("https://github.com/future-agi/omega")).toBeNull();
    const notFound = (async () => new Response("", { status: 404 })) as typeof fetch;
    await expect(resolveSource("github:future-agi/omega@main", checkout, notFound)).rejects.toThrow(/omega is not public yet; use a checkout/);
  });

  it("resolves the checkout by default", async () => {
    const source = await resolveSource(undefined, checkout);
    expect(source.label).toBe("checkout");
    expect(source.hubDir).toBe("hub");
    expect(source.commit).toMatch(/^[0-9a-f]{40}$/);
  });
});
