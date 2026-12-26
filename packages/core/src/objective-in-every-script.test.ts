/** Two goals are compared in every script: different work is kept, and work that is said twice in the same words is still refused. */
import { describe, expect, it } from "vitest";

import { createDelegateSocietyTool } from "./delegate-society-tool.js";
import {
  dedupeSubtasksByObjective,
  normalizeObjectiveText,
  objectiveSimilarity,
  OBJECTIVE_DUPLICATE_THRESHOLD,
} from "./tb-task-decomposition.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";
import type { JsonObject, ToolExecutionContext } from "./types.js";

/** A script, "say which name stands twice", "write the list in order", and a word that asks for the first politely. */
const GOALS: readonly (readonly [script: string, twice: string, sorted: string, please: string])[] =
  [
    [
      "Hindi",
      "सूची आशा, रवि, मीना, रवि, नेहा में बताओ कि कौन सा नाम दो बार आया है।",
      "सूची आशा, रवि, मीना, रवि, नेहा को वर्णमाला के क्रम में लिखो।",
      "कृपया ",
    ],
    [
      "Tamil",
      "ஆஷா, ரவி, மீனா, ரவி என்ற பட்டியலில் எந்தப் பெயர் இரண்டு முறை வருகிறது என்று சொல்.",
      "ஆஷா, ரவி, மீனா, ரவி என்ற பட்டியலை அகர வரிசையில் எழுது.",
      "தயவுசெய்து ",
    ],
    [
      "Arabic",
      "اذكر الاسم المكرر في القائمة: سارة، علي، منى، علي.",
      "اكتب القائمة سارة، علي، منى، علي حسب الترتيب الأبجدي.",
      "رجاء ",
    ],
    [
      "Hebrew",
      "מצא איזה שם מופיע פעמיים ברשימה: נועה, דוד, מאיה, דוד.",
      "כתוב את הרשימה נועה, דוד, מאיה, דוד לפי סדר האלף-בית.",
      "בבקשה ",
    ],
    [
      "Thai",
      "บอกว่าชื่อใดซ้ำกันในรายการ สมชาย มาลี สุดา มาลี",
      "เรียงรายการ สมชาย มาลี สุดา มาลี ตามลำดับตัวอักษร",
      "โปรด",
    ],
    [
      "Chinese",
      "找出名单王芳、李伟、张敏、李伟中重复的名字。",
      "把名单王芳、李伟、张敏、李伟按拼音顺序排列。",
      "请",
    ],
    [
      "Japanese",
      "名簿の佐藤、鈴木、高橋、鈴木から二回出てくる名前を答えてください。",
      "名簿の佐藤、鈴木、高橋、鈴木を五十音順に並べてください。",
      "では、",
    ],
    [
      "Korean",
      "명단 민수, 지영, 현우, 지영에서 두 번 나오는 이름을 말해 주세요.",
      "명단 민수, 지영, 현우, 지영을 가나다순으로 적어 주세요.",
      "제발 ",
    ],
    [
      "Greek",
      "Βρες ποιο όνομα υπάρχει δύο φορές στη λίστα Άννα, Νίκος, Ελένη, Νίκος.",
      "Γράψε τη λίστα Άννα, Νίκος, Ελένη, Νίκος με αλφαβητική σειρά.",
      "Παρακαλώ, ",
    ],
    [
      "Russian",
      "Скажи, какое имя стоит дважды в списке Анна, Иван, Ольга, Иван.",
      "Запиши список Анна, Иван, Ольга, Иван по алфавиту.",
      "Пожалуйста, ",
    ],
    [
      "French",
      "Compte la lettre é dans le texte de la page.",
      "Compte la lettre è dans le texte de la page.",
      "Merci : ",
    ],
    [
      "German",
      "Zähle, wie oft der Buchstabe ä im Text steht.",
      "Zähle, wie oft der Buchstabe ü im Text steht.",
      "Bitte: ",
    ],
    [
      "Danish",
      "Tæl, hvor mange gange bogstavet ø står i teksten.",
      "Tæl, hvor mange gange bogstavet å står i teksten.",
      "Venligst ",
    ],
  ];

const kept = (...objectives: readonly string[]): readonly string[] =>
  dedupeSubtasksByObjective(
    objectives.map((objective, index) => ({
      id: `lane-${index + 1}`,
      objective,
      successCriterion: "the answer is there",
    })),
  ).map((lane) => lane.id);

/** Typed on another keyboard: more spaces, every letter apart from its marks, and no full stop at the end. */
const typedAgain = (goal: string): string =>
  `  ${goal
    .replace(/[.。।]$/u, "")
    .replaceAll(" ", "  ")
    .normalize("NFD")} `;

/** The same letters with other signs between and around them. */
const otherSigns = (goal: string): string =>
  `  « ${goal.replace(/[.,:،、。।]/gu, "  —  ").normalize("NFD")} » !`;

describe("goals in every script", () => {
  it.each(GOALS)("%s: two different goals are two pieces of work", (_script, twice, sorted) => {
    expect(objectiveSimilarity(twice, sorted)).toBeLessThan(OBJECTIVE_DUPLICATE_THRESHOLD);
    expect(kept(twice, sorted)).toEqual(["lane-1", "lane-2"]);
  });

  it.each(GOALS)(
    "%s: a goal that is said twice in the same words is one piece of work, and one more word makes two",
    (_script, twice, _sorted, please) => {
      expect(normalizeObjectiveText(otherSigns(twice))).toBe(normalizeObjectiveText(twice));
      expect(kept(twice, typedAgain(twice))).toEqual(["lane-1"]);
      // Nothing here knows that this word only asks politely, or that a sign says nothing: a word can be a town, and a sign a grade
      // or an option. Work that is left out is worse than work that is done twice.
      expect(kept(twice, please + twice)).toEqual(["lane-1", "lane-2"]);
      expect(kept(twice, otherSigns(twice))).toEqual(["lane-1", "lane-2"]);
    },
  );

  it.each(GOALS)(
    "%s: a team starts for two different goals, and for one said twice it does not",
    async (_script, twice, sorted) => {
      const ran: string[] = [];
      const tool = createDelegateSocietyTool({
        workerProvider: {
          id: "worker",
          supports: ["text"],
          billing: "free",
          generate: async () => ({ content: "done" }),
        },
        emergenceProvider: createMockEmergenceProvider(),
        fanOutAdmission: true,
        memberWorkspaceIsolation: "read-only-lanes",
        workerExecutor: async ({ subtaskId, context }) => {
          ran.push(subtaskId);
          return `found (${context.subtask.successCriterion})`;
        },
      });
      const children = (...goals: readonly string[]) =>
        goals.map((goal, index) => ({
          id: `lane-${index + 1}`,
          goal,
          role: "explore",
          independent: true,
          scope: ["names"],
          dependsOn: [],
          successCriterion: 'the output of the tool contains exactly "names.txt"',
        }));
      const admission = async (...goals: readonly string[]): Promise<JsonObject> => {
        const output = await tool.execute(
          { task: twice, children: children(...goals) } as JsonObject,
          {} as ToolExecutionContext,
        );
        return (output as JsonObject)["admission"] as JsonObject;
      };
      expect(await admission(twice, typedAgain(twice))).toMatchObject({
        decision: "rejected",
        reason: "duplicate-objective",
      });
      expect(ran).toEqual([]);
      expect(await admission(twice, sorted)).toMatchObject({
        decision: "fan_out",
        admittedChildCount: 2,
      });
      expect([...ran].sort()).toEqual(["lane-1", "lane-2"]);
    },
  );

  it.each([
    ["Hindi, a vowel sign", "दिन शब्द का अर्थ लिखो", "दीन शब्द का अर्थ लिखो"],
    ["Thai, a tone sign", "เขียนบทความเรื่องข้าว", "เขียนบทความเรื่องข่าว"],
    ["Chinese, a number", "翻译第1章", "翻译第2章"],
    ["Arabic, its own digits", "ترجم الفصل ١", "ترجم الفصل ٢"],
    [
      "Hindi around a list in Latin letters",
      "a.md, b.md, c.md, d.md में वर्तनी सुधारो",
      "a.md, b.md, c.md, d.md का अनुवाद करो",
    ],
  ])("%s tells two goals apart", (_what, first, second) => {
    expect(kept(first, second)).toEqual(["lane-1", "lane-2"]);
  });

  it("cuts plain English text as it always did, and leaves out signs nobody sees", () => {
    expect(normalizeObjectiveText("  Read the README.md, then run_tests (v2.0)! ")).toBe(
      "read the readme md then run tests v2 0",
    );
    expect(normalizeObjectiveText("don\u2019t stop \u2014 go on\u2026 \u2705")).toBe(
      "don t stop go on",
    );
    // A soft hyphen, a byte-order mark, a joiner and the sign that colours an emoji are no letters and cut no word.
    expect(normalizeObjectiveText("\ufeffre\u00adport \u2714\ufe0f")).toBe("report");
    expect(normalizeObjectiveText("می\u200cخواهم")).toBe(normalizeObjectiveText("میخواهم"));
    expect(normalizeObjectiveText("Ｒｅｐｏｒｔ ｶﾞｲﾄﾞ")).toBe("report ガイド");
  });
});
