// `omega deploy teardown --local-docker` deletes the deployment's stored runs and access token: it needs --yes or an interactive
// answer, previews what goes before asking, offers --keep-data, and names every image tag it removed. The deployer is a synthetic
// seam; nothing here talks to Docker.
import { readFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as server from "@omega/agent-server";
import { deployCommand, deployHelp, type DeployCommandIo } from "./deploy-command.js";

const seam = vi.hoisted(() => ({ teardown: vi.fn(), preview: vi.fn() }));
vi.mock("@omega/agent-server", async (original) => ({
  ...await original<typeof import("@omega/agent-server")>(),
  teardownLocalDocker: seam.teardown, previewTeardownLocalDocker: seam.preview
}));
const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const TAGS = ["omega-deploy-sample:r3", "omega-deploy-sample:r4", "omega-deploy-sample:r5", "omega-deploy-sample:r6", "omega-deploy-sample:r7",
  "omega-deploy-sample:r8", "omega-deploy-sample-deps:abc123", "omega-deploy-sample:r9"];
const roots: string[] = [];
let project = "";
let tokenFile = "";

beforeEach(async () => {
  seam.teardown.mockReset(); seam.preview.mockReset();
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-teardown-confirm-")));
  roots.push(root);
  project = path.join(root, "project");
  await cp(FIXTURE, project, { recursive: true });
  const directory = path.join(project, ".omega/deploy/local/sample");
  await mkdir(directory, { recursive: true });
  tokenFile = path.join(directory, "token");
  await writeFile(path.join(directory, "deployment.json"), JSON.stringify({ schema: "omega-local-deployment/1", name: "sample", prefix: server.DEFAULT_RESOURCE_PREFIX, port: 3000,
    volume: "omega-deploy-sample-data", studio: false, current: 1,
    revisions: [{ revision: 1, image: "omega-deploy-sample:r1", container: "omega-deploy-sample-r1", bundleSha256: "f", contentSha256: "f", createdAt: "2026-10-31T00:00:00Z", status: "live" }] }));
});
afterEach(async () => { vi.clearAllMocks(); await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

function capture(answers?: readonly string[]) {
  const out: string[] = [], err: string[] = [], asked: string[] = [], queue = [...answers ?? []];
  const io: DeployCommandIo & { ask?: (prompt: string) => Promise<string> } = { print: (line) => { out.push(line); }, printError: (line) => { err.push(line); }, env: {},
    ...(answers === undefined ? {} : { ask: async (prompt: string) => { asked.push(prompt); return queue.shift() ?? ""; } }) };
  return { out, err, asked, io };
}
const flags = (...extra: string[]) => ["teardown", "--local-docker", "--project", project, "--name", "sample", ...extra];
const removedReport = (images: readonly string[] = TAGS.slice(0, 2), keptData = false) => ({ containers: ["omega-deploy-sample-r1", "omega-deploy-sample-front"], images,
  volumes: keptData ? [] : ["omega-deploy-sample-data"], keptData, networks: ["omega-deploy-sample-net"], tokenFile: keptData ? null : tokenFile, untaggedImages: [] });
const preview = () => ({ found: true, containers: ["omega-deploy-sample-r1", "omega-deploy-sample-front"], images: TAGS, untaggedImages: 2,
  volumes: ["omega-deploy-sample-data"], runStoreVolume: "omega-deploy-sample-data", networks: ["omega-deploy-sample-net"], tokenFile });

describe("omega deploy teardown --local-docker needs --yes or an interactive answer", () => {
  // Round 9: the refusal's last lines are the two commands that go ahead, each pasteable as printed (--keep-data needs no --yes).
  const refusalLines = (...extra: string[]) => ["Teardown permanently deletes sample's containers, images, stored runs, access token and network.",
    `To delete all of it: omega deploy teardown --local-docker --project ${project} --name sample${extra.map((arg) => ` ${arg}`).join("")} --yes`,
    `To keep the stored runs, the access token and the images: omega deploy teardown --local-docker --project ${project} --name sample${extra.map((arg) => ` ${arg}`).join("")} --keep-data`];
  it("refuses without --yes in a non-interactive shell: exit 2, the preview the prompt shows, then the --yes / --keep-data line, nothing touched", async () => {
    seam.preview.mockResolvedValue(preview());
    const run = capture();
    expect(await deployCommand(flags(), run.io)).toBe(2);
    expect(run.out).toEqual([]);
    expect(run.err).toHaveLength(1); // one error, several lines
    const lines = run.err[0]!.split("\n");
    expect(lines[0]).toBe("Teardown will permanently delete sample:");
    const shown = run.err[0]!;
    for (const item of ["omega-deploy-sample-r1", "omega-deploy-sample-front", ...TAGS, "omega-deploy-sample-data", tokenFile, "omega-deploy-sample-net"]) expect(shown, item).toContain(item);
    for (const label of ["  containers: ", "  images: ", "  run store: volume omega-deploy-sample-data (stored runs)", "  access token: ", "  network: "]) expect(lines.some((line) => line.startsWith(label)), label).toBe(true);
    expect(shown).toMatch(/2 untagged images/);
    // The --yes / --keep-data lines come last, after every preview line.
    expect(lines.slice(-3)).toEqual(refusalLines());
    expect(lines.findIndex((line) => line.startsWith("  network"))).toBeLessThan(lines.length - 3);
    expect(seam.preview).toHaveBeenCalledTimes(1);
    expect(seam.preview.mock.calls[0]![0]).toMatchObject({ name: "sample", projectRoot: project });
    expect(seam.teardown).not.toHaveBeenCalled();
  });

  it("the preview in the refusal is the one the prompt shows, line for line", async () => {
    seam.preview.mockResolvedValue(preview());
    const refused = capture();
    expect(await deployCommand(flags(), refused.io)).toBe(2);
    const asked = capture(["n"]);
    expect(await deployCommand(flags(), asked.io)).toBe(1);
    expect(refused.err[0]!.split("\n").slice(0, -3)).toEqual(asked.out.slice(0, -1));
  });

  it("a deployment with nothing to delete refuses with the refusal alone (its two commands), which is still true", async () => {
    seam.preview.mockResolvedValue({ found: false, containers: [], images: [], untaggedImages: 0, volumes: [], runStoreVolume: "omega-deploy-sample-data", networks: [], tokenFile: null });
    const run = capture();
    expect(await deployCommand(flags(), run.io)).toBe(2);
    expect(run.err).toHaveLength(1);
    expect(run.err[0]!.split("\n")).toEqual(refusalLines());
    expect(seam.teardown).not.toHaveBeenCalled();
  });

  it("a preview that cannot be read (Docker missing, a refusal) leaves the refusal alone (its two commands) and exit 2", async () => {
    seam.preview.mockRejectedValue(new Error("docker is not installed"));
    const run = capture();
    expect(await deployCommand(flags(), run.io)).toBe(2);
    expect(run.out).toEqual([]);
    expect(run.err).toHaveLength(1);
    expect(run.err[0]!.split("\n")).toEqual(refusalLines());
    expect(run.err[0]).not.toContain("docker is not installed");
    expect(seam.preview).toHaveBeenCalledTimes(1);
    expect(seam.teardown).not.toHaveBeenCalled();
  });

  it("--json without a terminal refuses with the refusal alone and no Docker call at all: the preview seam is not called", async () => {
    seam.preview.mockResolvedValue(preview());
    const run = capture();
    expect(await deployCommand(flags("--json"), run.io)).toBe(2);
    expect(run.out).toEqual([]);
    expect(run.err).toHaveLength(1);
    expect(run.err[0]!.split("\n")).toEqual(refusalLines("--json"));
    expect(seam.preview).not.toHaveBeenCalled();
    expect(seam.teardown).not.toHaveBeenCalled();
  });

  it("--yes tears down without asking or previewing", async () => {
    seam.teardown.mockResolvedValue(removedReport());
    const run = capture(["y"]);
    expect(await deployCommand(flags("--yes"), run.io)).toBe(0);
    expect(run.asked).toEqual([]);
    expect(seam.preview).not.toHaveBeenCalled();
    expect(seam.teardown).toHaveBeenCalledTimes(1);
    expect(seam.teardown.mock.calls[0]![0]).toMatchObject({ projectRoot: project, name: "sample" });
    expect(seam.teardown.mock.calls[0]![0].keepData).not.toBe(true);
  });

  it("--keep-data alone needs no --yes: it deletes neither the stored runs nor the token", async () => {
    seam.teardown.mockResolvedValue(removedReport([], true));
    const run = capture();
    expect(await deployCommand(flags("--keep-data"), run.io)).toBe(0);
    expect(seam.teardown.mock.calls[0]![0]).toMatchObject({ keepData: true });
    expect(run.err).toEqual([]);
  });

  it("an interactive shell previews every container, every image tag, the stored runs, the access token and the network before asking", async () => {
    seam.preview.mockResolvedValue(preview());
    seam.teardown.mockResolvedValue(removedReport(TAGS));
    const run = capture(["y"]);
    expect(await deployCommand(flags(), run.io)).toBe(0);
    const shown = run.out.join("\n");
    expect(seam.preview).toHaveBeenCalledTimes(1);
    for (const item of ["omega-deploy-sample-r1", "omega-deploy-sample-front", ...TAGS, "omega-deploy-sample-data", tokenFile, "omega-deploy-sample-net"]) expect(shown, item).toContain(item);
    expect(shown).not.toMatch(/and \d+ more/);
    expect(shown).toMatch(/stored runs/);
    expect(shown).toMatch(/2 untagged/);
    // The question offers --keep-data before anything is deleted.
    expect(run.asked).toHaveLength(1);
    expect(run.asked[0]).toContain("--keep-data");
    expect(seam.teardown).toHaveBeenCalledTimes(1);
    expect(seam.teardown.mock.calls[0]![0].keepData).not.toBe(true);
    // The preview came out before the answer was asked for, and before the deletion's own report.
    expect(run.out.findIndex((line) => line.includes("omega-deploy-sample:r9"))).toBeLessThan(run.out.findIndex((line) => line.startsWith("Removed sample")));
  });

  it.each([["", 1], ["n", 1], ["no", 1], ["anything else", 1]])("an interactive answer of %j cancels: nothing is removed, exit %i", async (answer, code) => {
    seam.preview.mockResolvedValue(preview());
    const run = capture([answer]);
    expect(await deployCommand(flags(), run.io)).toBe(code);
    expect(seam.teardown).not.toHaveBeenCalled();
    expect(run.out.join("\n")).toContain("Nothing was removed");
  });

  it.each(["k", "keep", "keep-data"])("an interactive answer of %j keeps the stored runs and the token (--keep-data)", async (answer) => {
    seam.preview.mockResolvedValue(preview());
    seam.teardown.mockResolvedValue(removedReport([], true));
    const run = capture([answer]);
    expect(await deployCommand(flags(), run.io)).toBe(0);
    expect(seam.teardown.mock.calls[0]![0]).toMatchObject({ keepData: true });
  });

  it.each(["y", "yes", "YES"])("an interactive answer of %j deletes everything", async (answer) => {
    seam.preview.mockResolvedValue(preview());
    seam.teardown.mockResolvedValue(removedReport());
    expect(await deployCommand(flags(), capture([answer]).io)).toBe(0);
    expect(seam.teardown.mock.calls[0]![0].keepData).not.toBe(true);
  });

  it("--json is never interactive: without --yes or --keep-data it refuses even at a terminal, and prints no preview or prompt before the JSON", async () => {
    seam.preview.mockResolvedValue(preview());
    const run = capture(["y"]);
    expect(await deployCommand(flags("--json"), run.io)).toBe(2);
    expect(run.out).toEqual([]);
    expect(run.asked).toEqual([]);
    expect(run.err).toHaveLength(1);
    expect(seam.preview).not.toHaveBeenCalled();
    expect(seam.teardown).not.toHaveBeenCalled();
  });

  it("the question says what k keeps (stored runs, token and images), and an aborted prompt (Ctrl+C, Ctrl+D) cancels like an answer of n", async () => {
    seam.preview.mockResolvedValue(preview());
    const answered = capture(["n"]);
    await deployCommand(flags(), answered.io);
    expect(answered.asked[0]).toMatch(/keep[^\n]*runs[^\n]*token[^\n]*images/);
    const aborted = capture();
    aborted.io.ask = async () => { throw Object.assign(new Error("Aborted with Ctrl+C"), { name: "AbortError" }); };
    expect(await deployCommand(flags(), aborted.io)).toBe(1);
    expect(aborted.out.join("\n")).toContain("Nothing was removed");
    expect(aborted.err).toEqual([]);
    expect(seam.teardown).not.toHaveBeenCalled();
  });

  it("an interactive teardown of a deployment with nothing to delete does not ask", async () => {
    seam.preview.mockResolvedValue({ found: false, containers: [], images: [], untaggedImages: 0, volumes: [], runStoreVolume: "omega-deploy-sample-data", networks: [], tokenFile: null });
    seam.teardown.mockResolvedValue({ containers: [], images: [], volumes: [], keptData: false, networks: [], tokenFile: null, untaggedImages: [] });
    const run = capture(["n"]);
    expect(await deployCommand(flags(), run.io)).toBe(0);
    expect(run.asked).toEqual([]);
    expect(seam.teardown).toHaveBeenCalledTimes(1);
  });

  it("the help and the flag text say teardown needs --yes (or an answer at the terminal) and that --keep-data keeps the data", () => {
    const line = deployHelp().split("\n").find((item) => item.startsWith("  omega deploy teardown --local-docker "))!;
    expect(line).toContain("--yes");
    expect(line).toContain("--keep-data");
    expect(line).toMatch(/asks|confirm/);
  });
});

describe("the teardown report names every removed image tag", () => {
  it("lists all eight tags, not five and a count, and its count is the number of names", async () => {
    seam.teardown.mockImplementation(async (options: { onObserved?: (facts: { found: boolean; dataRetained: boolean; nothingFound: boolean }) => void }) => {
      options.onObserved?.({ found: true, dataRetained: false, nothingFound: false });
      return removedReport(TAGS);
    });
    const run = capture();
    expect(await deployCommand(flags("--yes"), run.io)).toBe(0);
    expect(run.out).toContain(`  images: ${TAGS.length} tags removed (${TAGS.join(", ")})`);
    expect(run.out.join("\n")).not.toMatch(/images:.*more/);
  });

  it("an untagged image is named by its short id after the tags, and counted apart from them", async () => {
    seam.teardown.mockImplementation(async (options: { onObserved?: (facts: { found: boolean; dataRetained: boolean; nothingFound: boolean }) => void }) => {
      options.onObserved?.({ found: true, dataRetained: false, nothingFound: false });
      return { ...removedReport(TAGS.slice(0, 6)), untaggedImages: [`sha256:${"ab".repeat(32)}`, `sha256:${"cd".repeat(32)}`] };
    });
    const run = capture();
    expect(await deployCommand(flags("--yes"), run.io)).toBe(0);
    expect(run.out).toContain(`  images: 6 tags removed (${TAGS.slice(0, 6).join(", ")}); 2 untagged removed (abababababab, cdcdcdcdcdcd)`);
  });

  it("with no tag the line counts only the untagged images; with one tag it says tag, not tags", async () => {
    const observed = async (options: { onObserved?: (facts: { found: boolean; dataRetained: boolean; nothingFound: boolean }) => void }) => {
      options.onObserved?.({ found: true, dataRetained: false, nothingFound: false });
    };
    seam.teardown.mockImplementationOnce(async (options: Parameters<typeof observed>[0]) => { await observed(options); return { ...removedReport([]), untaggedImages: [`sha256:${"ab".repeat(32)}`] }; });
    const untagged = capture();
    expect(await deployCommand(flags("--yes"), untagged.io)).toBe(0);
    expect(untagged.out).toContain("  images: 1 untagged removed (abababababab)");
    seam.teardown.mockImplementationOnce(async (options: Parameters<typeof observed>[0]) => { await observed(options); return removedReport(["omega-deploy-sample:r1"]); });
    const single = capture();
    expect(await deployCommand(flags("--yes"), single.io)).toBe(0);
    expect(single.out).toContain("  images: 1 tag removed (omega-deploy-sample:r1)");
  });

  it("the deploy reference page documents the confirmation, the full image list and the revisions, status and rollback wording", () => {
    const page = readFileSync(fileURLToPath(new URL("../../../docs/public-docs/reference/cli/deploy.md", import.meta.url)), "utf8").replace(/\s+/g, " ");
    for (const text of ["asks before it deletes", "needs `--yes`", "exits `2`", "`--keep-data`", "tags removed", "untagged removed",
      "Rollback targets: r2, r3, r5, r7, r8 (r6 is live)", "a failed revision's image is removed at the next successful deploy",
      "`image removed`", "(image from r7)", "CHANGE", "IMAGE", "Front omega-deploy-<name>-front", "Roll back to r", "omega deploy rollback 12 --local-docker --name ux --yes",
      "cannot be rolled back to", "Last success", "Secrets", "r11 live; 10 earlier: 6 replaced, 3 image removed, 1 failed"]) {
      expect(page, text).toContain(text);
    }
    expect(page).not.toContain("Images are kept for the 5 most recent revisions.");
    // One merged column: no ROLLBACK column, no "(removed)" beside "image removed", no "same image as" in STATUS.
    for (const gone of ["ROLLBACK column", "ROLLBACK:", "`(removed)`", "same image as r", "keep their images for rollback"]) expect(page, gone).not.toContain(gone);
    expect(page).not.toContain("then `and <n> more`");
  });
});
