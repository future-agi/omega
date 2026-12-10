// Scripted Docker and HTTP; the deploy orchestration, record persistence and teardown are real.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { changeLocalDockerEnv, rollbackLocalDocker, scaleLocalDocker } from "./local-docker.js";
import { localDockerRevisions, teardownLocalDocker } from "./local-docker-ops.js";
import { LABELS, readLocalRecord, recordDirectory } from "./local-record.js";
import { NAME, NAMES, PREFIX, common, deploy, deployTimes, fake, imageRemovals, keptImages, markedRemoved, root } from "./testing/image-history.fixture.js";

vi.mock("./health-wait.js", () => ({ waitForHealth: vi.fn() }));

/** Damages the local record on disk: revision n's entry names `image` instead of its own. */
function damageRecordImages(images: Readonly<Record<number, string>>): void {
  const file = path.join(recordDirectory(root, NAME), "deployment.json");
  const record = JSON.parse(readFileSync(file, "utf8")) as { revisions: Array<{ revision: number; image: string }> };
  for (const item of record.revisions) if (Object.hasOwn(images, item.revision)) item.image = images[item.revision]!;
  writeFileSync(file, JSON.stringify(record, null, 2));
}
const skippedWarning = (image: string) =>
  `Skipped removing image ${image}: it is not one of ${NAME}'s revision images (the local record may be damaged)`;
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => from + index);

describe("a local deployment keeps the images of its five most recent source builds", () => {
  it("seven deploys keep exactly the images of revisions 3 to 7, and the record marks 1 and 2 as removed", async () => {
    await deployTimes(7);
    expect(readLocalRecord(root, NAME)!.current).toBe(7);
    expect(keptImages()).toEqual(range(3, 7));
    expect(markedRemoved()).toEqual([1, 2]);
  });

  it("each of the five kept revisions can be rolled back to without a build, and a removed one is refused naming the ones that can", async () => {
    await deployTimes(7);
    const mark = fake.calls.length;
    // The rollback records r8, serving r3's image re-tagged: no project build, only the relabel.
    await expect(rollbackLocalDocker({ ...common(), revision: 3 })).resolves.toMatchObject({ revision: 8, previousRevision: 7, image: NAMES.image(8),
      rollbackTarget: { revision: 3, image: NAMES.image(3) } });
    expect(fake.calls.slice(mark).filter((args) => args[0] === "build").map((args) => args[args.indexOf("--tag") + 1])).toEqual([NAMES.image(8)]);
    // A rollback removes no image.
    expect(imageRemovals(mark)).toEqual([]);
    expect(keptImages()).toEqual(range(3, 8));
    const refused = rollbackLocalDocker({ ...common(), revision: 1 });
    // The live revision (r8, after the rollback above) is named apart, not offered as one to roll back to.
    await expect(refused).rejects.toThrow("Revision 1's image was removed by a later deploy (a deploy keeps the 5 most recent distinct images by default). Valid rollback targets: r3, r4, r5, r6, r7 (r8 is live); or deploy again to build a new revision.");
    expect(readLocalRecord(root, NAME)!.current).toBe(8);
  });

  it("IMAGE-REMOVED-BEFORE-SECRETS a revision whose image a deploy removed is refused for its image before its secrets are asked for", async () => {
    for (let index = 0; index < 7; index += 1) await deploy({ secrets: { WALK_SECRET: "walk-secret-value" } });
    const mark = fake.calls.length;
    await expect(rollbackLocalDocker({ ...common(), revision: 1 })).rejects.toThrow("Revision 1's image was removed by a later deploy (a deploy keeps the 5 most recent distinct images by default). Valid rollback targets: r3, r4, r5, r6 (r7 is live); or deploy again to build a new revision.");
    // Only its image was looked at: nothing stopped or started.
    expect(fake.calls.slice(mark).map((args) => args.slice(0, 2).join(" "))).toEqual(["image inspect"]);
    // A revision that keeps its image has that image checked (owner label included) before its secrets are asked for; nothing else runs.
    const kept = fake.calls.length;
    await expect(rollbackLocalDocker({ ...common(), revision: 3 })).rejects.toThrow("needs its secrets again");
    expect(fake.calls.slice(kept).map((args) => args.slice(0, 2).join(" "))).toEqual(["image inspect"]);
    expect(readLocalRecord(root, NAME)!.current).toBe(7);
  });

  it("a failed revision's image goes at the next successful deploy, and it does not count toward the five", async () => {
    await deployTimes(3);
    fake.fail(4);
    await expect(deploy()).rejects.toThrow("Revision 3 is serving again.");
    fake.fail(undefined);
    await deploy();
    expect(readLocalRecord(root, NAME)!.revisions.find((item) => item.revision === 4)?.status).toBe("failed");
    expect(keptImages()).toEqual([1, 2, 3, 5]);
    // The record marks the failed revision's removed image too, so `revisions` shows (removed) for it; it stays "failed" (never served).
    expect(markedRemoved()).toEqual([4]);
    expect(readLocalRecord(root, NAME)!.revisions.find((item) => item.revision === 4)?.status).toBe("failed");
    // Its refusal lists the revisions that can be rolled back to, as a removed image's does.
    await expect(rollbackLocalDocker({ ...common(), revision: 4 })).rejects.toThrow(
      `Revision 4 of ${NAME} never served (it is failed); only a revision that went live before can be rolled back to. ` +
      "Valid rollback targets: r1, r2, r3 (r5 is live); or deploy again to build a new revision.");
    await deployTimes(2);
    expect(markedRemoved()).toEqual([1, 4]);
    expect(keptImages()).toEqual([2, 3, 5, 6, 7]);
  });

  it("env set and scale remove no image and share a source build slot", async () => {
    await deployTimes(2);
    let mark = fake.calls.length;
    await changeLocalDockerEnv({ ...common(), set: { A: "1" } });
    await scaleLocalDocker({ ...common(), memory: "768m" });
    expect(imageRemovals(mark)).toEqual([]);
    expect(keptImages()).toEqual([1, 2, 3, 4]);
    mark = fake.calls.length;
    await deploy();
    // r3 and r4 serve r2's image relabelled: they share a slot with r2.
    expect(keptImages()).toEqual([1, 2, 3, 4, 5]);
    expect(imageRemovals(mark).filter((args) => args.some((arg) => arg.startsWith(`${NAMES.repository}:r`)))).toEqual([]);
    await deployTimes(2);
    expect(keptImages()).toEqual(range(1, 7));
    expect(markedRemoved()).toEqual([]);
    // The env set revision can be rolled back to (as r8).
    await expect(rollbackLocalDocker({ ...common(), revision: 3 })).resolves.toMatchObject({ revision: 8, rollbackTarget: { revision: 3 } });
  });

  it("a revision made live again by a rollback counts as recently live, so the next deploy keeps it", async () => {
    await deployTimes(6);
    expect(keptImages()).toEqual(range(2, 6));
    // Round 11: the rollback is a revision of its own (r7, serving r2's image re-tagged), so it is the one that went live recently.
    await rollbackLocalDocker({ ...common(), revision: 2 });
    const progress: string[] = [];
    await deploy({ log: (line) => progress.push(line) });
    // Source builds selected: r8, r2 (served by r7), r6, r5 and r4.
    expect(keptImages()).toEqual([2, 4, 5, 6, 7, 8]);
    expect(markedRemoved()).toEqual([1, 3]);
    expect(progress.filter((line) => line.includes("cannot be rolled back to"))).toEqual([
      "r3 cannot be rolled back to (its image was removed; the 5 most recent distinct images are kept)"]);
    await expect(rollbackLocalDocker({ ...common(), revision: 3 })).rejects.toThrow("Revision 3's image was removed by a later deploy (a deploy keeps the 5 most recent distinct images by default). Valid rollback targets: r2, r4, r5, r6, r7 (r8 is live); or deploy again to build a new revision.");
    await expect(rollbackLocalDocker({ ...common(), revision: 7 })).resolves.toMatchObject({ revision: 9, previousRevision: 8, rollbackTarget: { revision: 7 } });
    expect(markedRemoved()).toEqual([1, 3]);
  });

  it("omega deploy revisions --local-docker marks a revision whose image was removed", async () => {
    await deployTimes(7);
    const views = await localDockerRevisions({ projectRoot: root, name: NAME, docker: fake.docker });
    expect(views!.map((view) => [view.revision, (view as unknown as Record<string, unknown>).imageRemoved === true]))
      .toEqual([[7, false], [6, false], [5, false], [4, false], [3, false], [2, true], [1, true]]);
    expect(views!.filter((view) => Object.hasOwn(view, "imageRemoved")).map((view) => view.revision)).toEqual([2, 1]);
  });

  it("IMAGE-PROVENANCE an env set or scale revision records the revision that built its image, and a rollback the revision it replaced", async () => {
    await deployTimes(2);
    await changeLocalDockerEnv({ ...common(), set: { A: "1" } }); // r3 serves r2's image
    await scaleLocalDocker({ ...common(), memory: "768m" }); // r4 serves r3's image (the revision its progress line names)
    // Round 11: a rollback records a new revision (r5) whose image is revision 1's, re-tagged.
    await expect(rollbackLocalDocker({ ...common(), revision: 1 })).resolves.toMatchObject({ revision: 5, previousRevision: 4 });
    const recorded = new Map(readLocalRecord(root, NAME)!.revisions.map((item) => [item.revision, item as unknown as Record<string, unknown>]));
    expect([3, 4, 5].map((n) => [recorded.get(n)!.imageOf, recorded.get(n)!.change])).toEqual([[2, "env"], [3, "scale"], [1, "rollback"]]);
    for (const n of [1, 2]) expect(Object.hasOwn(recorded.get(n)!, "imageOf") || Object.hasOwn(recorded.get(n)!, "change"), `r${n}`).toBe(false);
    for (const n of [1, 2, 3, 4, 5]) expect(Object.keys(recorded.get(n)!).filter((key) => key.startsWith("rolledBack")), `r${n}`).toEqual([]);
    const views = (await localDockerRevisions({ projectRoot: root, name: NAME, docker: fake.docker }))!.map((view) => view as unknown as Record<string, unknown>);
    expect(views.map((view) => [view.revision, view.imageOf, view.change, view.rolledBackFrom, typeof view.rolledBackAt]))
      .toEqual([[5, 1, "rollback", undefined, "undefined"], [4, 3, "scale", undefined, "undefined"], [3, 2, "env", undefined, "undefined"],
        [2, undefined, undefined, undefined, "undefined"], [1, undefined, undefined, undefined, "undefined"]]);
    // A rollback to an env set revision records a rollback revision; the env set revision keeps where its image came from.
    await rollbackLocalDocker({ ...common(), revision: 3 });
    expect(readLocalRecord(root, NAME)!.revisions.find((item) => item.revision === 6)).toMatchObject({ imageOf: 3, change: "rollback" });
    expect(readLocalRecord(root, NAME)!.revisions.find((item) => item.revision === 3)).toMatchObject({ imageOf: 2, change: "env" });
  });

  it("teardown removes every image of the deployment, the kept history included", async () => {
    await deployTimes(6);
    await changeLocalDockerEnv({ ...common(), set: { A: "1" } });
    // The env set removed nothing: r2..r6 kept by the sixth deploy, and r7 serving r6's image relabelled.
    expect(keptImages()).toEqual(range(2, 7));
    await teardownLocalDocker({ projectRoot: root, name: NAME, docker: fake.docker });
    expect([...fake.images]).toEqual([]);
    expect(readLocalRecord(root, NAME)).toBeUndefined();
  });
});

describe("an image removal driven by the local record only ever removes this deployment's own revision images", () => {
  it("a damaged record naming postgres:16 and another deployment's images among old revisions: none is removed, each is warned about, and a correct name still goes", async () => {
    await deployTimes(5);
    // Images on the same host that are not this deployment's: the caller's database, another deployment's revision, and a
    // deployment whose name merely extends this one's (its repository starts with this repository).
    const others = ["postgres:16", "other-deploy:r3", `${NAMES.repository}-other:r3`];
    fake.foreignImage("postgres:16");
    fake.foreignImage("other-deploy:r3", { [LABELS.prefix]: "other", [LABELS.name]: "deploy" });
    fake.foreignImage(`${NAMES.repository}-other:r3`, { [LABELS.prefix]: PREFIX, [LABELS.name]: `${NAME}-other` });
    damageRecordImages({ 1: others[0]!, 2: others[1]!, 3: others[2]! });
    const progress: string[] = [];
    const mark = fake.calls.length;
    // r6..r9: revisions 1 to 4 fall out of the five kept.
    for (let index = 0; index < 4; index += 1) await deploy({ log: (line) => progress.push(line) });
    const removed = imageRemovals(mark).flatMap((args) => args.slice(2));
    // Every deploy that drops a damaged entry warns about it again: r1 drops at r6, r2 at r7, r3 at r8 (the record stays damaged).
    const warned = { "postgres:16": 4, "other-deploy:r3": 3, [`${NAMES.repository}-other:r3`]: 2 } as Record<string, number>;
    for (const image of others) {
      expect(removed).not.toContain(image);
      expect(fake.images.has(image)).toBe(true);
      expect(progress.filter((line) => line.includes(skippedWarning(image)))).toHaveLength(warned[image]!);
    }
    // Revision 4's entry names its own image: it is removed as before, without a warning.
    expect(removed).toContain(NAMES.image(4));
    expect(fake.images.has(NAMES.image(4))).toBe(false);
    expect(progress.filter((line) => line.includes("Skipped removing image"))).toHaveLength(9);
    expect(keptImages()).toEqual([1, 2, 3, ...range(5, 9)]);
  });

  it("a name that matches this deployment's naming still goes through the shared-image guard", async () => {
    await deployTimes(5);
    // Damaged to name revision 5's image, which a kept revision serves: it stays, and nothing is warned about.
    damageRecordImages({ 1: NAMES.image(5) });
    const progress: string[] = [];
    const mark = fake.calls.length;
    await deploy({ log: (line) => progress.push(line) });
    expect(imageRemovals(mark).flatMap((args) => args.slice(2))).not.toContain(NAMES.image(5));
    expect(keptImages()).toEqual(range(1, 6));
    expect(progress.filter((line) => line.includes("Skipped removing image"))).toEqual([]);
  });

  it("teardown removes by its label inventory only: an image a damaged record names is left alone", async () => {
    await deployTimes(2);
    fake.foreignImage("postgres:16");
    fake.foreignImage("other-deploy:r3", { [LABELS.prefix]: "other", [LABELS.name]: "deploy" });
    damageRecordImages({ 1: "postgres:16", 2: "other-deploy:r3" });
    const mark = fake.calls.length;
    await teardownLocalDocker({ projectRoot: root, name: NAME, docker: fake.docker });
    const removed = imageRemovals(mark).flatMap((args) => args.slice(2));
    for (const image of ["postgres:16", "other-deploy:r3"]) expect(fake.images.has(image)).toBe(true);
    expect(removed.some((ref) => ref === "postgres:16" || ref === "other-deploy:r3")).toBe(false);
    // This deployment's own images (found by their labels, not by the record) are gone.
    expect([...fake.images].sort()).toEqual(["other-deploy:r3", "postgres:16"]);
    expect(readLocalRecord(root, NAME)).toBeUndefined();
  });
});

describe("a deploy that removes old images says so, once, after it goes live", () => {
  it("R11-D-NO-SBOM-LINE: a build deploy's progress has no SBOM line (the SBOM stays in the result and omega deploy sbom)", async () => {
    const progress: string[] = [];
    const deployed = await deploy({ log: (line) => progress.push(line) });
    expect(progress.filter((line) => line.startsWith("SBOM:"))).toEqual([]);
    expect(deployed.sbom).toMatchObject({ runtimePackages: 1 });
  });

  it("does not name a failed revision among the images it removed: the failed revision's image goes quietly, and the revisions footer says so once", async () => {
    await deployTimes(3);
    fake.fail(4);
    await expect(deploy()).rejects.toThrow("Revision 3 is serving again.");
    fake.fail(undefined);
    const progress: string[] = [];
    await deploy({ log: (line) => progress.push(line) });
    expect(progress.filter((line) => line.includes("cannot be rolled back to"))).toEqual([]);
  });

  it("reports each pruned revision once with the distinct image limit", async () => {
    const said: string[][] = [];
    for (let index = 0; index < 7; index += 1) {
      const progress: string[] = [];
      await deploy({ log: (line) => progress.push(line) });
      said.push(progress.filter((line) => line.includes("cannot be rolled back to")));
    }
    expect(said).toEqual([[], [], [], [], [],
      ["r1 cannot be rolled back to (its image was removed; the 5 most recent distinct images are kept)"],
      ["r2 cannot be rolled back to (its image was removed; the 5 most recent distinct images are kept)"]]);
  });

  it("a deploy that removes two at once names both", async () => {
    await deployTimes(5);
    await changeLocalDockerEnv({ ...common(), set: { A: "1" } });
    // r6 shares r5's build: a four-build deploy prunes r1 and r2 and keeps the tags for r3 through r7.
    const progress: string[] = [];
    await deploy({ keepImages: 4, log: (line) => progress.push(line) });
    expect(progress.filter((line) => line.includes("cannot be rolled back to"))).toEqual([
      "r1 and r2 cannot be rolled back to (their images were removed; the 4 most recent distinct images are kept)"]);
    // A rollback, an env set and a scale remove no image, so they say nothing about images.
    const quiet: string[] = [];
    await rollbackLocalDocker({ ...common(), revision: 4, log: (line) => quiet.push(line) });
    await changeLocalDockerEnv({ ...common(), set: { B: "1" }, log: (line) => quiet.push(line) });
    expect(quiet.filter((line) => line.includes("cannot be rolled back to"))).toEqual([]);
  });
});
