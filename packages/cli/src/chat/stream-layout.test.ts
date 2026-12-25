import { describe, expect, it } from "vitest";
import { renderAssistant } from "../chat-render.js";
import { createStreamLayout } from "./stream-layout.js";

const options = { color: false, width: 100 } as const;

/** Answers of a model, and the forms that need more than one line to be read. */
const ANSWERS: readonly string[] = [
  "Here’s a balanced **beginner running plan for every day of the week**:\n\n| Day | Workout |\n|---|---|\n| **Monday** | **Easy run:** 20–30 minutes at a conversational pace |\n| **Tuesday** | **Strength or cross-training:** 30 minutes—squats, lunges, calf raises, planks, and cycling or swimming |\n| **Wednesday** | **Intervals:** 5-minute warm-up, then 6 × 1 minute brisk running / 2 minutes easy walking or jogging, followed by a cool-down |\n| **Thursday** | **Rest or gentle recovery:** 20–30-minute walk and light stretching |\n| **Friday** | **Easy run:** 25–35 minutes relaxed |\n| **Saturday** | **Long easy run:** 35–50 minutes; increase gradually, not more than about 10% per week |\n| **Sunday** | **Rest:** Complete rest or gentle mobility work |\n\nKeep the easy runs slow enough that you can speak in full sentences. Stop if you experience sharp pain, dizziness, or chest pain.",
  "Here’s a balanced **7-day running plan** for a beginner-to-intermediate runner. It includes recovery so you don’t run hard every day.\n\n| Day | Workout |\n|---|---|\n| **Monday** | **Easy run:** 25–35 minutes at a conversational pace |\n| **Tuesday** | **Intervals:** 10-minute warm-up, then 6 × 1 minute fast / 2 minutes easy, 10-minute cool-down |\n| **Wednesday** | **Recovery run:** 20–30 minutes very easy—or brisk walking if sore |\n| **Thursday** | **Tempo run:** 10-minute easy warm-up, 15–20 minutes comfortably hard, 10-minute cool-down |\n| **Friday** | **Rest or cross-training:** cycling, swimming, mobility, or strength training |\n| **Saturday** | **Long easy run:** 40–60 minutes at a relaxed pace |\n| **Sunday** | **Easy run:** 20–30 minutes, or take a full rest day if fatigued |\n\n**Guidelines:**\n- Keep about **80% of your running easy**.\n- Increase weekly distance by no more than roughly **10%**.\n- Warm up and cool down before speed workouts.\n- Take an extra rest day for sharp pain, unusual fatigue, or persistent soreness.\n- If you’re new to running, use **run/walk intervals**—for example, 2 minutes running and 1 minute walking.",
  "The **mean** of a dataset tells you its **average value**—the value you’d get if the total were distributed equally among all data points.\n\nCalculate it by:\n\n\\[\n\\text{Mean}=\\frac{\\text{sum of all values}}{\\text{number of values}}\n\\]\n\nFor example, for `2, 4, 6`:\n\n\\[\n\\frac{2+4+6}{3}=4\n\\]\n\nSo the mean is **4**.",
  "The **mean** of a dataset tells you its **average value**—a measure of the dataset’s central tendency.\n\nTo calculate it:\n\n\\[\n\\text{Mean}=\\frac{\\text{sum of all values}}{\\text{number of values}}\n\\]\n\nFor example, for the dataset \\(2, 4, 6, 8\\):\n\n\\[\n\\text{Mean}=\\frac{2+4+6+8}{4}=5\n\\]\n\nSo, the dataset’s mean is **5**.\n\nThe mean is useful for summarizing data, but it can be strongly affected by **outliers**. For example, one unusually large value can pull the mean upward.",
  "2*3*4 = 24, and 10 * 5 * 2 = 100. A power: x**2 + y**2 = z**2, and 2**10 = 1024.\nOpen my_file_name.py and __init__.py, or all *.js,*.ts files. **`/cost`** shows the sum.\nIt costs $5 to $10. Then `cp $SRC/$DST`, or without marks: export PATH=$PATH:$HOME/bin\n设$x=5$，则$x^2=25$。 共有3**种方法**。",
  "Fixed `add.js`: it now adds `a + b` instead of subtracting `a - b`.\nVerified with `npm test` — all tests pass.",
  "Run it with:\n```bash\ncd ~/tiny\n\nnpm test\n```\nThen **stop**.",
  "# Title\n\n- one **bold** thing\n- two\n  - `three`\n\n1. first\n2. second\n\n> quoted *words*\n\n---\nend",
  "| Name | Role |\n|---|---|\n| Ada | **eng** |\n| Lin | pm |\n\nThat is all, a | b.",
  "Open \\[ is text, and so is this\n\nnext $$ too",
  "a lone ` and a lone * and [not a link] in a longer sentence that goes on for some words",
];

function drawnIn(
  text: string,
  size: number,
): { readonly shown: string; readonly steps: readonly string[] } {
  let shown = "";
  const steps: string[] = [];
  const layout = createStreamLayout((part) => {
    shown += part;
  }, options);
  for (let i = 0; i < text.length; i += size) {
    layout.push(text.slice(i, i + size));
    steps.push(shown);
  }
  layout.flush();
  return { shown, steps };
}

describe("an answer drawn while it streams", () => {
  it.each(ANSWERS)("looks as if it had been drawn at the end: %j", (text) => {
    const whole = renderAssistant(text, { ...options, laidOut: true }).replaceAll("\n", "\n  ");
    for (const size of [1, 2, 3, 7, 24, 1_000]) {
      expect({ size, shown: drawnIn(text, size).shown }).toEqual({ size, shown: whole });
    }
  });

  it("never shows a sign on the way that the finished answer does not show", () => {
    for (const text of ANSWERS) {
      const { shown, steps } = drawnIn(text, 1);
      for (const step of steps) expect(shown.startsWith(step), step).toBe(true);
    }
  });

  it("lets plain words flow and does not wait for the end of a paragraph", () => {
    const text = "The project adds two numbers and has one test for it.";
    const { steps } = drawnIn(text, 1);
    expect(steps[30]).toBe("The project adds two numbers");
  });

  it("prints what waits before a tool card, and nothing of an answer that was withdrawn", () => {
    let shown = "";
    const layout = createStreamLayout((part) => {
      shown += part;
    }, options);
    layout.push("Now I run **the tests**");
    layout.flush();
    expect(shown).toBe("Now I run the tests");
    layout.push("| half | a table |\n");
    layout.drop();
    layout.push("Done.");
    layout.flush();
    expect(shown).toBe("Now I run the testsDone.");
  });

  it("keeps colours whole", () => {
    let shown = "";
    const layout = createStreamLayout(
      (part) => {
        shown += part;
      },
      { color: true, width: 100 },
    );
    for (const letter of "so **bold words** and `code` here\n") layout.push(letter);
    expect(shown).toBe(
      `${renderAssistant("so **bold words** and `code` here", { color: true, width: 100, laidOut: true })}\n  `,
    );
  });
});
