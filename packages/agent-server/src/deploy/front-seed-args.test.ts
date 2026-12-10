// The seed run and the created front are the front's own container, built from argument lists only (front-proxy.ts).
import { describe, expect, it } from "vitest";
import { FRONT_STATE_DIR, frontCreateArgs, frontRunArgs, frontSeedArgs } from "./front-proxy.js";
import { LocalDeployError } from "./local-record.js";

const IMAGE = `sha256:${"a".repeat(64)}`, VOLUME = "omega-deploy-fixture-front-state";
const labels = ["--label", "org.omega.deploy.name=fixture"];

describe("front seed and created-front arguments", () => {
  it("the seed run has no network, no port, no capability, a read-only root and the state volume only, as root, removed on exit", () => {
    const args = frontSeedArgs({ image: IMAGE, stateVolume: VOLUME, labels });
    expect(args.slice(0, 7)).toEqual(["run", "--rm", "-i", "--network", "none", "--user", "0"]);
    expect(args).toEqual(expect.arrayContaining(["--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true",
      "--volume", `${VOLUME}:${FRONT_STATE_DIR}`, "--label", "org.omega.deploy.role=front-seed", ...labels]));
    expect(args).not.toContain("--publish");
    expect(args.filter(arg => arg === "--volume")).toHaveLength(1);
    expect(args.at(-4)).toBe(IMAGE);
    expect(args.at(-1)).toBe("set");
  });

  it("a seed run refuses a volume name that is a path or an option, and an image that is an option", () => {
    for (const stateVolume of ["/etc", "-v", "a/b", "", "x:y"]) expect(() => frontSeedArgs({ image: IMAGE, stateVolume, labels })).toThrow(LocalDeployError);
    expect(() => frontSeedArgs({ image: "--privileged", stateVolume: VOLUME, labels })).toThrow(LocalDeployError);
    expect(() => frontSeedArgs({ image: IMAGE, stateVolume: VOLUME, labels: ["--privileged", "x"] })).toThrow(LocalDeployError);
  });

  it("a created front is the front's run without its detach and run verb, and takes its image where a run takes it", () => {
    const options = { container: "fixture-front", image: IMAGE, network: "fixture-net", stateVolume: VOLUME, publish: ["--publish", "127.0.0.1:18461:8080"], labels };
    const created = frontCreateArgs(options), run = frontRunArgs(options);
    expect(created[0]).toBe("create");
    expect(created.slice(1)).toEqual(run.slice(2));
    expect(created).not.toContain("--detach");
    expect(created.at(-3)).toBe(IMAGE);
    expect(created).toEqual(expect.arrayContaining(["--user", "node", "--publish", "127.0.0.1:18461:8080"]));
  });
});
