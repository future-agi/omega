// What reviewers rate, and on which scale. A queue stores its criteria as feedback keys: a plain key ("helpful") is a
// thumbs up or down; "quality:1-5" is a five-step scale with labels. The feedback written to a run uses the plain name
// (the part before the colon), with the label as its value and the step as its score, so a reader of the run's feedback
// needs no knowledge of the queue.

export type Scale = "thumbs" | "1-5";
/** The feedback key of a plain thumbs up or down: its words name it, so the key is not shown. */
export const THUMBS_KEY = "thumbs";
export interface Criterion { readonly name: string; readonly scale: Scale }

/** The labels of the five steps, lowest first. */
export const FIVE_STEP_LABELS: readonly string[] = ["Poor", "Fair", "OK", "Good", "Excellent"];
/** The name a criterion is written under: letters, digits, dot, underscore, colon and dash, starting with a letter or digit. */
export const CRITERION_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,100}$/;

/** The feedback key a queue stores for a criterion. */
export function criterionKey(criterion: Criterion): string {
  return criterion.scale === "1-5" ? `${criterion.name}:1-5` : criterion.name;
}
/** The criterion a stored key names; a key with an unknown suffix is read as a thumbs criterion under its whole text. */
export function parseCriterion(key: string): Criterion {
  if (key.endsWith(":1-5") && key.length > 4) return { name: key.slice(0, -4), scale: "1-5" };
  return { name: key, scale: "thumbs" };
}
/** A criterion's name for people: "answer_quality" reads "answer quality". */
export function criterionTitle(name: string): string {
  const spaced = name.replace(/[_-]+/g, " ").trim();
  return spaced === "" ? name : spaced.charAt(0).toUpperCase() + spaced.slice(1);
}
/** Turns what a person typed ("Answer quality") into a name the server accepts ("Answer_quality"); undefined when nothing usable is left. */
export function criterionNameFrom(text: string): string | undefined {
  const name = text.trim().replace(/\s+/g, "_").replace(/[^A-Za-z0-9._-]/g, "");
  return CRITERION_NAME_PATTERN.test(name) ? name : undefined;
}
/** The words of one judgement: "Thumbs up", "Good (4 of 5)". Anything else shows its value or score as text. */
export function judgementWords(value: unknown, score: unknown): string | undefined {
  if (typeof value === "boolean") return value ? "Thumbs up" : "Thumbs down";
  if (typeof score === "number" && Number.isInteger(score) && score >= 1 && score <= 5 && typeof value === "string" && FIVE_STEP_LABELS.includes(value)) return `${value} (${String(score)} of 5)`;
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (typeof score === "boolean") return score ? "Yes" : "No";
  if (typeof score === "number") return String(score);
  return undefined;
}

/** "Just now", "3 min ago", "2 hours ago", "5 days ago"; "Unknown time" for text that is not a time. Kept tiny: the run view and run record load it. */
export function ago(iso: string, now: number): string {
  const m = Math.floor(Math.max(0, now - Date.parse(iso)) / 60_000);
  const [n, unit] = m < 60 ? [m, "min"] : m < 1440 ? [Math.floor(m / 60), "hour"] : [Math.floor(m / 1440), "day"];
  return Number.isNaN(m) ? "Unknown time" : m < 1 ? "Just now" : `${n} ${unit}${unit !== "min" && n !== 1 ? "s" : ""} ago`;
}
