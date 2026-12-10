/**
 * harness-os/contracts/internal.ts - private normalization and validation primitives shared
 * across the shared contract slice (refs, ground-truth, promotion). NOT re-exported from
 * `index.ts`: these are trusted-input helpers (`requiredText` throws on empty input) plus small
 * structural validators used by the `validate*` parsers. Keeping them here means `export *` in the
 * barrel can never leak them onto the public surface.
 */

export function finitePositiveNumber(value: number | undefined, field: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${field} must be a non-negative finite number.`);
  }
  return value;
}

export function requiredText(value: string | undefined, field: string): string {
  const text = value?.trim() ?? "";
  if (text.length === 0) {
    throw new Error(`${field} is required.`);
  }
  return text;
}

export function optionalText(value: string | undefined): string | undefined {
  const text = value?.trim();
  return text && text.length > 0 ? text : undefined;
}

export function uniqueStrings(values: readonly string[] | undefined): readonly string[] | undefined {
  if (values === undefined) {
    return undefined;
  }
  const output = Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
  return output.length > 0 ? output : undefined;
}

export function uniqueRequiredStrings(values: readonly string[]): readonly string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

export function cleanObject<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}

export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function requireString(value: unknown, path: string, issues: { path: string; message: string }[]): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    issues.push({ path, message: "Expected a non-empty string." });
  }
}

export function requireExactString(value: unknown, expected: string, path: string, issues: { path: string; message: string }[]): void {
  const before = issues.length;
  requireString(value, path, issues);
  // A blank or non-string value already has its issue; a second "Expected X." for the same path is noise.
  if (issues.length === before && typeof value === "string" && value !== expected) {
    issues.push({ path, message: `Expected ${expected}.` });
  }
}

export function requireOneOf(value: unknown, allowed: readonly string[], path: string, issues: { path: string; message: string }[]): void {
  if (typeof value !== "string" || !allowed.includes(value)) {
    issues.push({ path, message: `Expected one of: ${allowed.join(", ")}.` });
  }
}
