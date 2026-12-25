import { afterEach, expect, it, vi } from "vitest";
import { validateJsonAgainstOutputSchema } from "./structured-io.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

function said(answer: string): string {
  const check = validateJsonAgainstOutputSchema(answer, { type: "object" });
  return check.ok ? "" : check.errors.join("; ");
}

it("shows no part of a known value in what JSON.parse says of the answer", () => {
  const value = ["zqxwlo", "Vkjhqw", "Xzpvkq", "Jwxyzq"].join("");
  vi.stubEnv("VAULT_API_KEY", value);
  for (const answer of [`${value} is it`, `{"a":1} ${value}`, value]) {
    expect(said(answer)).toMatch(/^Output is not valid JSON \(.+\)\.$/u);
    for (let at = 0; at + 3 <= value.length; at += 1)
      expect(said(answer)).not.toContain(value.slice(at, at + 3));
  }
});

it("quotes an answer without such a value as it is", () => {
  expect(said("river")).toContain('"river"');
});
