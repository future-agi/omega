import { describe, expect, it, vi } from "vitest";
import type { JsonObject, JsonValue } from "@omega/core";
import { fitTeamResult } from "./team-answer-room.js";

const SAVED = { path: ".tool-output/team.txt", isWhole: true };
const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");
/** A team's result as the tool gives it: the answers one after the other, and lists that name every part. */
const result = (answers: string[], bad = -1): JsonObject => ({
  ok: true,
  admission: {
    admittedChildCount: answers.length,
    admittedChildIds: answers.map((_, i) => `shop-${i}`),
  },
  criterionChecks: answers.map((_, i) => ({ subtaskId: `shop-${i}`, satisfied: i !== bad })),
  completedMemberResults: answers.map((_, i) => ({
    subtaskId: `shop-${i}`,
    status: i === bad ? "failed" : "succeeded",
  })),
  mergedArtifact: answers.join("\n---\n"),
  summary: "Outcome: succeeded.",
});
const page = (i: number, lines: number, of = "Open from nine to five. "): string =>
  Array.from({ length: lines }, (_, line) => `Shop ${i}, line ${line + 1}: ${of.repeat(4)}`).join(
    "\n",
  );
const text = (value: JsonValue): string => String((value as JsonObject)["mergedArtifact"]);

describe("the room for a team's answer", () => {
  it("leaves an answer that fits as it is, and saves nothing", async () => {
    const save = vi.fn(async () => SAVED);
    const short = result([page(1, 5), page(2, 5)]);
    expect(await fitTeamResult(short, 100_000, save)).toBe(short);
    expect(await fitTeamResult({ ok: false, error: "no" }, 5, save)).toEqual({
      ok: false,
      error: "no",
    });
    expect(save).not.toHaveBeenCalled();
  });

  it("gives the beginning of each of a hundred long answers, and says in which line of the file each goes on", async () => {
    const answers = Array.from({ length: 100 }, (_, i) => page(i, 50));
    let whole = "";
    const fit = await fitTeamResult(result(answers), 170_000, async (all) => {
      whole = all;
      return SAVED;
    });
    expect(bytes(fit)).toBeLessThan(175_000);
    expect(bytes(fit)).toBeGreaterThan(120_000);
    expect(whole).toBe(answers.join("\n---\n"));
    const [note, ...shown] = text(fit).split("\n---\n");
    expect(note).toContain(SAVED.path);
    expect(note).toContain("do not start it again");
    expect(shown).toHaveLength(100);
    const lines = whole.split("\n");
    for (const [i, one] of shown.entries()) {
      const [, start, line] =
        /^([\s\S]*)\n\[… cut here, goes on in line (\d+) of the file\]$/u.exec(one)!;
      expect(answers[i]!.startsWith(start!)).toBe(true);
      expect(lines[Number(line) - 1]!.startsWith(start!.split("\n").at(-1)!)).toBe(true);
    }
  });

  it("leaves short answers whole and cuts only the long one", async () => {
    const answers = [page(0, 3), page(1, 2_000), page(2, 3)];
    const [, ...shown] = text(
      await fitTeamResult(result(answers), 40_000, async () => SAVED),
    ).split("\n---\n");
    expect(shown[0]).toBe(answers[0]);
    expect(shown[1]!.length).toBeGreaterThan(20_000);
    expect(shown[2]).toBe(answers[2]);
  });

  it("keeps the parts that went wrong in the long lists, and the number of all", async () => {
    const fit = (await fitTeamResult(
      result(
        Array.from({ length: 3_000 }, (_, i) => page(i, 1)),
        2_900,
      ),
      100_000,
      async () => SAVED,
    )) as JsonObject;
    expect(bytes(fit)).toBeLessThan(110_000);
    expect(fit["admission"]).toMatchObject({ admittedChildCount: 3_000 });
    expect(JSON.stringify(fit["completedMemberResults"])).toContain('"status":"failed"');
    expect(JSON.stringify(fit["criterionChecks"])).toContain('"satisfied":false');
    expect(text(fit)).toMatch(/\d+ of them are not shown at all/u);
  });

  it("names every part that failed, also when there are more than the lists hold", async () => {
    const many = result(Array.from({ length: 100 }, (_, i) => page(i, 50)));
    const members = (many["completedMemberResults"] as JsonObject[]).map((one, i) => ({
      ...one,
      status: i < 60 ? "failed" : "succeeded",
    }));
    const fit = (await fitTeamResult(
      { ...many, completedMemberResults: members },
      170_000,
      async () => SAVED,
    )) as JsonObject;
    const named = String(fit["failedSubtaskIds"]).split(", ");
    expect(named).toEqual(members.slice(0, 60).map((one) => one["subtaskId" as never]));
  });

  it("shortens the reasons too when every part has failed and there is no answer", async () => {
    const { mergedArtifact: _none, ...failed } = result(Array.from({ length: 2_000 }, () => ""));
    const why = failed["completedMemberResults"] as JsonObject[];
    const fit = (await fitTeamResult(
      {
        ...failed,
        ok: false,
        answerConstraint: `${why.map((one) => `${String(one["subtaskId"])} (the provider refused it)`).join("; ")}. Say plainly which lane failed.`,
      },
      50_000,
      async () => undefined,
    )) as JsonObject;
    expect(bytes(fit)).toBeLessThan(20_000);
    expect(fit["mergedArtifact"]).toBeUndefined();
    expect(fit["answerConstraint"]).toMatch(
      /^shop-0 \(the provider refused it\).*Say plainly which lane failed\.$/u,
    );
  });

  it("counts letters that take more bytes, and never cuts one in two", async () => {
    const answers = Array.from({ length: 20 }, (_, i) => page(i, 200, "九点到五点营业😀"));
    const fit = await fitTeamResult(result(answers), 50_000, async () => SAVED);
    expect(bytes(fit)).toBeLessThan(52_000);
    expect(text(fit)).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
  });

  it("says that the rest is lost when it could not be saved", async () => {
    const fit = await fitTeamResult(
      result([page(0, 900), page(1, 900)]),
      20_000,
      async () => undefined,
    );
    expect(text(fit)).toContain("could not be saved");
    expect(text(fit)).not.toContain("of the file");
  });
});
