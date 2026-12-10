import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const dockerPage = readFileSync(new URL("../../../docs/public-docs/deploy/docker.md", import.meta.url), "utf8");
const flatten = (text: string): string => text.replace(/\s+/gu, " ");

describe("machine and sandbox permission repair documentation", () => {
  it("names the command-driver override, lifecycle limitation and root warning", () => {
    expect(flatten(readme)).toContain('env: { OMEGA_MACHINE_DOCKER_USER: "UID:GID" }');
    expect(flatten(readme)).toContain("`0:0` runs as ROOT and is not recommended.");
    expect(flatten(readme)).toContain("Provision a new machine after changing this setting; adopted containers keep their existing user.");
  });

  it("names both harness and direct-provider override forms with the root warning", () => {
    expect(flatten(dockerPage)).toContain('container: { user: "UID:GID" }');
    expect(flatten(dockerPage)).toContain('createContainerSandboxProvider({ user: "UID:GID" })');
    expect(flatten(dockerPage)).toContain("`0:0` runs as ROOT and is not recommended.");
    expect(flatten(dockerPage)).not.toContain("The runtime error may mention neither `node` nor `container.user`.");
    expect(flatten(dockerPage)).toContain("The provider does not detect this mismatch or choose the override automatically.");
    // The existing explicit root opt-in remains available, not made into a default.
    const block = dockerPage.match(/<!-- sandbox-root-mapped-workspace -->\s*<!-- include: [^\s]+ -->\s*```json\s*([\s\S]*?)\s*```/u);
    expect(block).not.toBeNull();
    expect(JSON.parse(block![1]!)).toEqual({
      sandbox: "container", container: { image: "omega-agent-sandbox:latest", user: "0:0" }
    });
  });
});
