// A field's refusal goes as soon as what it holds is valid: one concern, pure. The refusals a send met (by field path)
// are kept only for the fields the draft still gets wrong; the form-wide refusal (path "") stays until the next send.

import { formValue, type Draft } from "../input/form-value.js";
import type { FormField } from "../input/form-schema.js";

export function stillRefused(field: FormField, draft: Draft, refused: ReadonlyMap<string, string>): ReadonlyMap<string, string> {
  if (refused.size === 0) return refused;
  const result = formValue(field, draft);
  const failing = new Set(result.ok ? [] : result.problems.map((problem) => problem.path));
  return new Map([...refused].filter(([path]) => path === "" || failing.has(path)));
}
