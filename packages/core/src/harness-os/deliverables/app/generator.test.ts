import { describe, expect, it } from "vitest";

import type { ModelRequest, ModelResponse } from "../../../types.js";
import { isDeliverableError } from "../errors.js";
import type { GeminiPort } from "../types.js";
import { appGenerator, generateAppSpec } from "./generator.js";
import { MAX_APP_FIELDS, normalizeAppSpec } from "./normalize.js";
import { renderAppHtml } from "./render.js";
import type { AppSpec } from "./types.js";

/** A stub provider that returns a fixed body — hermetic, no network. */
function stubProvider(body: string): GeminiPort {
  return {
    id: "stub:test",
    supports: ["text"],
    async generate(_request: ModelRequest): Promise<ModelResponse> {
      return { content: body };
    }
  };
}

/** A realistic, deliberately-messy model output (an unknown field type, a select without options, dup keys). */
const SAMPLE = {
  title: "Habit Tracker",
  tagline: "Keep streaks alive",
  theme: { accent: "#0ea5e9", mode: "light" },
  entity: {
    singular: "Habit",
    plural: "Habits",
    fields: [
      { name: "name", label: "Habit", type: "text", required: true },
      { name: "frequency", label: "Frequency", type: "select", options: ["Daily", "Weekdays", "Weekly"] },
      { name: "target", label: "Target (minutes)", type: "number" },
      { name: "notes", label: "Notes", type: "textarea", inList: false }
    ]
  }
};

describe("app normalize", () => {
  it("passes a well-formed model object through deterministically", () => {
    const a = normalizeAppSpec(SAMPLE);
    const b = normalizeAppSpec(JSON.parse(JSON.stringify(SAMPLE)));
    expect(a).toEqual(b);
    expect(a.title).toBe("Habit Tracker");
    expect(a.entity.singular).toBe("Habit");
    expect(a.entity.fields).toHaveLength(4);
    expect(a.entity.fields[0]).toMatchObject({ name: "name", label: "Habit", type: "text", required: true });
    expect(a.entity.fields[1]).toMatchObject({ type: "select", options: ["Daily", "Weekdays", "Weekly"] });
  });

  it("repairs drift: unknown types fall to text, a choice-less select degrades to text, dup keys are deduped", () => {
    const spec = normalizeAppSpec({
      title: "Messy",
      entity: {
        singular: "Thing",
        fields: [
          { name: "Status", label: "Status", type: "dropdown" },
          { name: "status", label: "Status 2", type: "select" },
          { name: "status", label: "Status 3", type: "select", options: ["Open", 42, "Open", "Closed"] },
          { name: "1st contact", label: "First contact", type: "date" }
        ]
      }
    });
    const [a, b, c, d] = spec.entity.fields;
    expect(a).toMatchObject({ name: "status", type: "text" });
    expect(b).toMatchObject({ name: "status_2", type: "text" });
    expect("options" in b!).toBe(false); // a choice-less select degrades to a plain text field
    expect(c).toMatchObject({ name: "status_3", type: "select", options: ["Open", "42", "Closed"] });
    expect(d).toMatchObject({ name: "f_1st_contact", type: "date" });
    // the plural falls back to a naive "<singular>s" when the model omits it
    expect(spec.entity.plural).toBe("Things");
  });

  it("clamps oversized field lists and never returns an unusable, field-less app", () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ name: `f${i}`, label: `F${i}`, type: "text" }));
    expect(normalizeAppSpec({ title: "x", entity: { fields: many } }).entity.fields).toHaveLength(MAX_APP_FIELDS);
    const empty = normalizeAppSpec({ entity: {} });
    expect(empty.title).toBe("Untitled App");
    expect(empty.entity.fields).toEqual([{ name: "title", label: "Title", type: "text", required: true }]);
    expect(empty.entity).toMatchObject({ singular: "Item", plural: "Items" });
  });

  it("clamps the accent to a stylesheet-safe value (hex or color name; expressions dropped)", () => {
    expect(normalizeAppSpec({ title: "x", theme: { accent: "#A0b1C2" } }).theme?.accent).toBe("#A0b1C2");
    expect(normalizeAppSpec({ title: "x", theme: { accent: "INDIGO" } }).theme?.accent).toBe("indigo");
    expect(
      normalizeAppSpec({ title: "x", theme: { accent: "red; } body { display: none" } }).theme?.accent
    ).toBeUndefined();
    // a caller-supplied accent hint is the fallback when the model omits one
    expect(
      normalizeAppSpec({ title: "x" }, { input: { prompt: "p", accent: "#123456" } }).theme?.accent
    ).toBe("#123456");
  });
});

describe("app generation (injected provider)", () => {
  it("extracts the app model from a fenced, prose-wrapped model response", async () => {
    const body = `Here is your app:\n\`\`\`json\n${JSON.stringify(SAMPLE)}\n\`\`\`\nEnjoy!`;
    const spec = await generateAppSpec(stubProvider(body), { prompt: "a habit tracker" });
    expect(spec.title).toBe("Habit Tracker");
    expect(spec.entity.fields.map((f) => f.name)).toEqual(["name", "frequency", "target", "notes"]);
  });

  it("fails honestly (generation_failed) when the model returns no JSON object", async () => {
    await expect(generateAppSpec(stubProvider("no json here"), { prompt: "x" })).rejects.toSatisfy(
      (error) => isDeliverableError(error) && error.code === "generation_failed"
    );
  });

  it("fails honestly (generation_failed) when the model call itself fails", async () => {
    const failing: GeminiPort = {
      id: "stub:failing",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        throw new Error("upstream 503");
      }
    };
    await expect(generateAppSpec(failing, { prompt: "x" })).rejects.toSatisfy(
      (error) =>
        isDeliverableError(error) && error.code === "generation_failed" && error.message.includes("upstream 503")
    );
  });

  it("requires a non-empty prompt", async () => {
    await expect(generateAppSpec(stubProvider("{}"), { prompt: "   " })).rejects.toSatisfy(
      (error) => isDeliverableError(error) && error.code === "generation_failed"
    );
  });
});

describe("appGenerator (framework surface)", () => {
  it("generates via the injected gemini and renders a REAL interactive app — never a prompt echo", async () => {
    const brief = "a habit tracker with a frequency and a daily target";
    const result = await appGenerator.generate(
      { prompt: brief, options: { mode: "light", accent: "#0ea5e9" } },
      { gemini: stubProvider(JSON.stringify(SAMPLE)) }
    );
    expect(result.title).toBe("Habit Tracker");
    const html = appGenerator.render(result.spec);
    expect(html).toContain('<meta name="generator" content="omega-app/v1">');
    // a working app: CRUD scaffolding + client-side persistence, not the passthrough's prompt echo card
    expect(html).toContain("localStorage");
    expect(html).toContain('"singular":"Habit"');
    expect(html).not.toContain('<div class="label">Prompt</div>');
  });

  it("is a pure function of the spec (identical bytes across renders)", () => {
    const spec = normalizeAppSpec(SAMPLE) as AppSpec;
    expect(renderAppHtml(spec)).toBe(renderAppHtml(spec));
  });

  it("exports the app bundle as html and rejects an unsupported format honestly", async () => {
    const spec = normalizeAppSpec(SAMPLE) as AppSpec;
    const out = await appGenerator.export!(spec, "html");
    expect(out.mime).toContain("text/html");
    expect(out.filename).toBe("habit-tracker.html");
    expect(new TextDecoder().decode(out.bytes)).toBe(renderAppHtml(spec));
    await expect(appGenerator.export!(spec, "apk")).rejects.toSatisfy(
      (error) => isDeliverableError(error) && error.code === "unsupported_format"
    );
  });
});
