import {
  FILE_READ_MAX_BYTES,
  type JsonObject,
  type JsonValue,
  type ToolExecutionContext,
} from "@omega/core";
import { describe, expect, it } from "vitest";
import { fitDelegationAnswer } from "./delegate-society-answer.js";

/** A delegation of `count` members, each with an answer of `chars` characters on several lines. */
function delegation(count: number, chars: number, failed = 0): JsonObject {
  const text = (i: number) =>
    `Area ${i} begins.\n${`line of area ${i}\n`.repeat(Math.ceil(chars / 16)).slice(0, chars)}\nArea ${i} ends.`;
  return {
    ok: true,
    completedMemberCount: count,
    completedMemberResults: Array.from({ length: count + failed }, (_, i) => ({
      societyId: "node_c1cf0625-294c-4986-9b98-4f66979ff9f2",
      memberId: `candidate-${i}`,
      subtaskId: `area-${i}`,
      status: i < count ? "succeeded" : "failed",
      ...(i < count ? {} : { error: "timed out" }),
    })),
    criterionChecks: Array.from({ length: count }, (_, i) => ({
      subtaskId: `area-${i}`,
      successCriterion: `output contains exactly "Area ${i} ends."`,
      satisfied: i !== 3,
    })),
    mergedArtifact: Array.from({ length: count }, (_, i) => text(i)).join("\n---\n"),
    mesh: { log: { messages: Array.from({ length: count }, () => "x".repeat(200)) } },
    summary: "Delegated.",
  };
}
/** The part of the plan each member's answer is for, as the delegation records it. */
const lanesOf = (result: JsonObject) =>
  new Map(
    String(result["mergedArtifact"])
      .split("\n---\nArea ")
      .map((text, i) => [i === 0 ? text : `Area ${text}`, `area-${i}`]),
  );
/** Half a character: the first unit of a pair without its second, or the second without its first. */
const HALF = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
function files() {
  const written = new Map<string, string>();
  const sandbox = {
    async writeFile(path: string, content: string) {
      written.set(path, content);
    },
    async listFiles() {
      return [];
    },
  };
  return { written, context: { sandbox } as unknown as ToolExecutionContext };
}
const sizeOf = (value: JsonValue) => JSON.stringify(value).length;

describe("the answer of a delegation, as the chat's model reads it", () => {
  it("is whole while it is short, and nothing is saved", async () => {
    const { written, context } = files();
    const result = delegation(8, 8_000);
    expect(await fitDelegationAnswer(result, context, lanesOf(result))).toBe(result);
    expect(written.size).toBe(0);
  });

  it.each([
    [80, 8_000],
    [500, 8_000],
    [2, 400_000],
  ])("of %i members with %i characters each names every one and fits", async (count, chars) => {
    const { written, context } = files();
    const result = delegation(count, chars, 2);
    const answer = (await fitDelegationAnswer(result, context, lanesOf(result))) as Record<
      string,
      JsonValue
    >;
    expect(sizeOf(result)).toBeGreaterThan(600_000);
    expect(sizeOf(answer)).toBeLessThan(130_000);
    const merged = answer["mergedArtifact"] as string;
    const saved = [...written].filter(([name]) => name.includes("delegate_to_society"));
    for (const [path, text] of saved) {
      expect(answer["answersNote"]).toContain(path);
      expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(FILE_READ_MAX_BYTES);
    }
    for (let i = 0; i < count; i += 1) {
      const section = merged.split(`## area-${i}\n`)[1]!.split("\n\n## ")[0]!;
      expect(section).toContain(`Area ${i} begins.`);
      // The rest of this answer starts on the line it says, in the file.
      const where = /more characters(?: in file (\d+))? from line (\d+)\]$/u.exec(section)!;
      const full = saved[Number(where[1] ?? 1) - 1]![1];
      const shown = section.split("\n").at(-1)!.split(" … [")[0]!;
      expect(full.split("\n")[Number(where[2]) - 1]!.startsWith(shown)).toBe(true);
      expect(full).toContain(`Area ${i} ends.`);
    }
    const members = answer["completedMemberResults"] as JsonObject[];
    expect(members).toHaveLength(count + 2);
    expect(members.at(-1)).toMatchObject({ subtaskId: `area-${count + 1}`, error: "timed out" });
    expect(answer["summary"]).toBe("Delegated.");
    if (count > 3) expect(answer["criterionChecks"]).toMatchObject([{ subtaskId: "area-3" }]);
  });

  it("gives what short answers leave to the long ones", async () => {
    const { context } = files();
    const result = {
      ok: true,
      mergedArtifact: [...Array.from({ length: 50 }, () => "short"), "y".repeat(200_000)].join(
        "\n---\n",
      ),
    };
    const answer = (await fitDelegationAnswer(result, context, new Map())) as JsonObject;
    expect(String(answer["mergedArtifact"]).length).toBeGreaterThan(55_000);
    expect(answer["mergedArtifact"]).toContain("## answer 50\nshort\n");
  });

  it("says so when the full texts cannot be saved", async () => {
    const answer = (await fitDelegationAnswer(
      delegation(80, 8_000),
      undefined,
      lanesOf(delegation(80, 8_000)),
    )) as JsonObject;
    expect(answer["answersNote"]).toContain("could not be saved");
    expect(answer["mergedArtifact"]).toContain("Area 79 begins.");
    expect(answer["mergedArtifact"]).not.toContain("from line");
  });

  it("never cuts an answer in the middle of a character", async () => {
    const { context } = files();
    // Two lengths before the emoji, so whatever the share is, one of them would be cut inside a pair.
    const texts = Array.from(
      { length: 40 },
      (_, i) => `${"x".repeat(i % 2)}${"\u{1F600}".repeat(4_000)}`,
    );
    const result: JsonObject = {
      ok: false,
      completedMemberResults: [
        { subtaskId: "a", status: "failed", error: texts[0]! },
        { subtaskId: "b", status: "failed", error: texts[1]! },
      ],
      mergedArtifact: texts.join("\n---\n"),
    };
    const answer = (await fitDelegationAnswer(result, context, new Map())) as JsonObject;
    expect(answer["mergedArtifact"]).toContain("\u{1F600} … [");
    expect(String(answer["mergedArtifact"])).not.toMatch(HALF);
    for (const member of answer["completedMemberResults"] as JsonObject[])
      expect(String(member["error"])).not.toMatch(HALF);
  });

  it("keeps the part's name when an answer has a `---` line of its own", async () => {
    const { written, context } = files();
    const lines = (i: number) => `line of area ${i}\n`.repeat(400);
    const texts = Array.from({ length: 20 }, (_, i) =>
      i % 2 === 0
        ? `Summary\n---\nArea ${i}\n${lines(i)}\n---\nend of ${i}`
        : `Area ${i}\n${lines(i)}end of ${i}`,
    );
    // One that is the beginning of another, and one the delegation does not know.
    texts.push("Summary", `Summary\n---\nunknown\n${lines(99)}`);
    const lanes = new Map(texts.slice(0, 21).map((text, i) => [text, `area-${i}`]));
    const result: JsonObject = { ok: true, mergedArtifact: texts.join("\n\n---\n") };
    const answer = (await fitDelegationAnswer(result, context, lanes)) as JsonObject;
    const headings = String(answer["mergedArtifact"]).match(/^## .*$/gmu);
    expect(headings).toEqual([
      ...texts.slice(0, 21).map((_, i) => `## area-${i}`),
      "## answer 22",
      "## answer 23",
    ]);
    for (const text of texts.slice(0, 20)) expect([...written.values()].join("")).toContain(text);
  });
});
