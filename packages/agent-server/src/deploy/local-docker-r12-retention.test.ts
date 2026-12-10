import { expect, it, vi } from "vitest";
import { rollbackLocalDocker } from "./local-docker.js";
import { retentionWarning, revisionImageHistory, rollbackTargets } from "./local-image-history.js";
import { readLocalRecord, type LocalRevision } from "./local-record.js";
import { NAME, NAMES, common, deploy, deployTimes, fake, imageRemovals, keptImages, markedRemoved, root } from "./testing/image-history.fixture.js";

vi.mock("./health-wait.js", () => ({ waitForHealth: vi.fn() }));

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => from + index);
const item = (revision: number, fields: Partial<LocalRevision> = {}): LocalRevision => ({
  revision, image: NAMES.image(revision), container: NAMES.container(revision), status: "replaced",
  createdAt: new Date(Date.UTC(2026, 10, 26, 8, revision)).toISOString(), ...fields
});
const one = "Warning: when revision 19 goes live, the image of r10 is removed (the 5 most recent distinct images are kept), so r10 stops being a rollback target. To keep it, add --keep-images 6.";
const many = "Warning: when revision 16 goes live, the images of r10 and r11 are removed (the 5 most recent distinct images are kept), so they stop being rollback targets. To keep them, add --keep-images 7.";
const warnings = (progress: readonly string[]) => progress.filter((line) => line.startsWith("Warning: when revision"));
const removedTags = (mark: number) => imageRemovals(mark).map((args) => args.at(-1));

it("r19 prunes only r10 from the walk's r1 through r18 history", () => {
  const revisions = [
    ...range(1, 9).map((n) => item(n, { imageRemoved: true, ...(n === 5 || n === 7 ? { status: "failed" } : {}) })),
    ...range(10, 14).map((n) => item(n)),
    item(15, { imageOf: 11, change: "rollback" }), item(16, { imageOf: 14, change: "rollback" }),
    item(17, { imageOf: 15, change: "rollback" }), item(18, { imageOf: 16, change: "rollback", status: "live" })
  ];
  const plan = revisionImageHistory(revisions, 19, NAMES.image(19), 18, NAMES.repository);
  expect(plan.remove).toEqual([NAMES.image(10)]);
  expect([...plan.kept].sort((a, b) => a - b)).toEqual(range(11, 19));
  expect(retentionWarning(19, plan, 5)).toBe(one);
});

it("a single-target warning precedes the project build and cleanup follows cutover", async () => {
  await deployTimes(14);
  for (const revision of [11, 14, 15, 16]) await rollbackLocalDocker({ ...common(), revision });
  const progress: string[] = [], mark = fake.calls.length;
  await deploy({ log: (line) => {
    progress.push(line);
    if (line === one) {
      expect(readLocalRecord(root, NAME)!.current).toBe(18);
      expect(removedTags(mark)).toEqual([]);
      expect(fake.images.has(NAMES.image(19))).toBe(false);
    }
  } });
  expect(warnings(progress)).toEqual([one]);
  expect(progress.indexOf(one)).toBeLessThan(progress.findIndex((line) => line.startsWith(`Building ${NAMES.image(19)} `)));
  expect(removedTags(mark)).toEqual([NAMES.image(10)]);
  expect(keptImages()).toEqual(range(11, 19));
  expect(rollbackTargets(readLocalRecord(root, NAME)!)).toEqual(range(11, 18));
});

async function seedSixBuilds() {
  await deployTimes(14);
  await deploy({ keepImages: 6 });
  expect(keptImages()).toEqual(range(10, 15));
}

it("a multi-target warning precedes the build and suggests the smallest limit", async () => {
  await seedSixBuilds();
  const progress: string[] = [], mark = fake.calls.length;
  await deploy({ log: (line) => progress.push(line) });
  expect(warnings(progress)).toEqual([many]);
  expect(progress.indexOf(many)).toBeLessThan(progress.findIndex((line) => line.startsWith(`Building ${NAMES.image(16)} `)));
  expect(removedTags(mark)).toEqual([NAMES.image(10), NAMES.image(11)]);
});

it("keepImages 7 keeps r10 and r11 on that deploy without recording a setting", async () => {
  await seedSixBuilds();
  const progress: string[] = [], mark = fake.calls.length;
  await deploy({ keepImages: 7, log: (line) => progress.push(line) });
  expect(warnings(progress)).toEqual([]);
  expect(removedTags(mark)).toEqual([]);
  expect(keptImages()).toEqual(range(10, 16));
  expect(readLocalRecord(root, NAME)).not.toHaveProperty("keepImages");
  await deploy();
  expect(keptImages()).toEqual(range(13, 17));
});

it("failed-only cleanup removes the failed image without a rollback warning", async () => {
  await deployTimes(5);
  fake.fail(6);
  await expect(deploy()).rejects.toThrow("Revision 5 is serving again.");
  fake.fail(undefined);
  const progress: string[] = [], mark = fake.calls.length;
  await deploy({ keepImages: 6, log: (line) => progress.push(line) });
  expect(warnings(progress)).toEqual([]);
  expect(removedTags(mark)).toEqual([NAMES.image(6)]);
  expect(markedRemoved()).toEqual([6]);
});

it("a deploy that fails after warning preserves the planned rollback targets", async () => {
  await seedSixBuilds();
  fake.fail(16);
  const progress: string[] = [], mark = fake.calls.length;
  await expect(deploy({ log: (line) => progress.push(line) })).rejects.toThrow("Revision 15 is serving again.");
  expect(warnings(progress)).toEqual([many]);
  expect(removedTags(mark)).toEqual([]);
  expect(readLocalRecord(root, NAME)!.current).toBe(15);
  expect(rollbackTargets(readLocalRecord(root, NAME)!)).toEqual(range(10, 14));
});

it("the warning counts pruned builds, even when several tags share one", () => {
  const revisions = [item(1), item(2, { imageOf: 1, change: "env" }), item(3, { imageOf: 2, change: "scale" }),
    item(4, { status: "live" }), item(5, { status: "failed", imageOf: 4, change: "rollback" })];
  const plan = revisionImageHistory(revisions, 6, NAMES.image(6), 4, NAMES.repository, 2);
  expect([...plan.removed]).toEqual([1, 2, 3]);
  expect([...plan.removedFailed]).toEqual([5]);
  expect(retentionWarning(6, plan, 2)).toContain("To keep them, add --keep-images 3.");
});

it("damaged cyclic provenance does not merge builds", () => {
  const revisions = [item(1, { imageOf: 2, change: "env" }), item(2, { imageOf: 1, change: "rollback", status: "live" })];
  const plan = revisionImageHistory(revisions, 3, NAMES.image(3), 2, NAMES.repository, 2);
  expect(plan.remove).toEqual([NAMES.image(1)]);
  expect([...plan.kept]).toEqual([3, 2]);
});

it("advice caps the suggested flag value at 100", () => {
  const plan = revisionImageHistory(range(1, 101).map((n) => item(n)), 102, NAMES.image(102), 101, NAMES.repository, 100);
  expect(retentionWarning(102, plan, 100)).toMatch(/No --keep-images value keeps them all \(100 is the most\); roll back to one of them first to keep it serving\.$/u);
});

it("the deployer rejects invalid counts and prebuilt image use before Docker", async () => {
  for (const keepImages of [0, 1, 101, 2.5, Number.NaN]) {
    await expect(deploy({ keepImages })).rejects.toThrow("keepImages must be a whole number from 2 to 100.");
  }
  await expect(deploy({ keepImages: 7, imageUri: `registry.example/omega@sha256:${"a".repeat(64)}` }))
    .rejects.toThrow("keepImages is for a deploy that builds the project, not --image-uri.");
  expect(fake.calls).toEqual([]);
});
