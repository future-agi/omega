import { afterEach, describe, expect, it, vi } from "vitest";
import { createId } from "./id.js";

describe("memory identifier generation", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("uses getRandomValues for a version 4 UUID when randomUUID is unavailable (a page that is not a secure context)", () => {
    vi.stubGlobal("crypto", {
      getRandomValues(bytes: Uint8Array) {
        bytes.fill(7);
        return bytes;
      }
    });
    expect(createId("memory")).toBe("memory_07070707-0707-4707-8707-070707070707");
  });

  it("refuses to make an identifier without Web Crypto, instead of falling back to the clock", () => {
    vi.stubGlobal("crypto", undefined);
    expect(() => createId("memory")).toThrow(/Web Crypto is required/u);
    vi.stubGlobal("crypto", {});
    expect(() => createId("memory")).toThrow(/getRandomValues is required/u);
  });

  it("keeps 100k concurrently generated identifiers unique", async () => {
    const ids = await Promise.all(
      Array.from({ length: 100_000 }, () => Promise.resolve().then(() => createId("memory")))
    );
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.every((id) =>
      /^memory_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(id)
    )).toBe(true);
  });
});
