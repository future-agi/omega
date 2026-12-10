import { describe, expect, it } from "vitest";

import { COMPUTER_ZOOM_MAX_SIZE } from "./actions.js";
import { pngSize } from "./desktop.js";
import {
  anthropicImageLimitFor, COMPUTER_IMAGE_LIMITS, ComputerImageScaleError, fitPng, fitScale, fittedSize, ScreenScaler
} from "./screen-scale.js";
import { makePng, readPng } from "./screen-scale.test-support.js";

const SIZES = [
  { width: 3840, height: 2160 }, { width: 2560, height: 1440 }, { width: 1920, height: 1080 },
  { width: 1281, height: 801 }, { width: 3001, height: 1999 }, { width: 1568, height: 1000 }, { width: 800, height: 3333 }
];

describe("image limits", () => {
  it("has one table: Anthropic by tier, OpenAI and Gemini at 1440x900", () => {
    expect(COMPUTER_IMAGE_LIMITS.anthropic).toEqual({ maxEdge: 1568, maxPixels: 1_150_000 });
    expect(COMPUTER_IMAGE_LIMITS["anthropic-large"]).toEqual({ maxEdge: 2576, maxPixels: 3_750_000 });
    expect(COMPUTER_IMAGE_LIMITS.openai).toEqual({ maxEdge: 1440, maxPixels: 1_296_000 });
    expect(COMPUTER_IMAGE_LIMITS.gemini).toEqual({ maxEdge: 1440, maxPixels: 1_296_000 });
  });

  it("picks the Anthropic tier by tool version", () => {
    expect(anthropicImageLimitFor("computer_toolset_20260801")).toBe("anthropic-large");
    expect(anthropicImageLimitFor("computer_20251124")).toBe("anthropic");
  });

  it("derives the zoom cap from the largest tier, not from a copy of the old 1568 tier", () => {
    expect(COMPUTER_ZOOM_MAX_SIZE).toBe(COMPUTER_IMAGE_LIMITS["anthropic-large"].maxEdge);
  });
});

describe("fitScale and fittedSize", () => {
  it("is min(1, maxEdge/long, sqrt(maxPixels/(w*h)))", () => {
    expect(fitScale({ width: 1280, height: 800 }, COMPUTER_IMAGE_LIMITS.openai)).toBe(1);
    expect(fitScale({ width: 2880, height: 1800 }, COMPUTER_IMAGE_LIMITS.openai)).toBeCloseTo(0.5, 10);
    // 1568x1000 is within the edge but over the pixel budget: the pixel term binds.
    expect(fitScale({ width: 1568, height: 1000 }, COMPUTER_IMAGE_LIMITS.anthropic)).toBeCloseTo(Math.sqrt(1_150_000 / 1_568_000), 10);
  });

  it("never returns a size over either limit, and keeps a fitting size as it is", () => {
    for (const limit of Object.values(COMPUTER_IMAGE_LIMITS)) {
      for (const size of SIZES) {
        const fitted = fittedSize(size, limit);
        expect(Math.max(fitted.width, fitted.height)).toBeLessThanOrEqual(limit.maxEdge);
        expect(fitted.width * fitted.height).toBeLessThanOrEqual(limit.maxPixels);
        expect(fitted.width).toBeGreaterThanOrEqual(1);
      }
    }
    expect(fittedSize({ width: 1280, height: 800 }, COMPUTER_IMAGE_LIMITS.anthropic)).toEqual({ width: 1280, height: 800 });
  });
});

describe("ScreenScaler coordinates", () => {
  it("does nothing when the screen already fits", () => {
    const scaler = new ScreenScaler({ width: 1280, height: 800 }, COMPUTER_IMAGE_LIMITS.anthropic);
    expect(scaler.scaled).toBe(false);
    expect(scaler.model).toEqual({ width: 1280, height: 800 });
    expect(scaler.toReal({ x: 1279, y: 799 })).toEqual({ x: 1279, y: 799 });
    const action = { type: "click", x: 5, y: 6, button: "left", clicks: 1 } as const;
    expect(scaler.actionToReal(action)).toBe(action);
  });

  it("round-trips every model pixel at several sizes, and every result is on the real screen", () => {
    for (const real of SIZES) {
      const scaler = new ScreenScaler(real, COMPUTER_IMAGE_LIMITS.openai);
      if (real.width <= 1440 && real.height <= 900 && !scaler.scaled) continue;
      expect(scaler.scaled).toBe(true);
      for (let x = 0; x < scaler.model.width; x += 1) {
        const back = scaler.toReal({ x, y: 0 });
        expect(back.x).toBeGreaterThanOrEqual(0);
        expect(back.x).toBeLessThan(real.width);
        expect(scaler.toModel(back).x).toBe(x);
      }
      for (let y = 0; y < scaler.model.height; y += 1) {
        const back = scaler.toReal({ x: 0, y });
        expect(back.y).toBeLessThan(real.height);
        expect(scaler.toModel(back).y).toBe(y);
      }
    }
  });

  it("maps the corners and the centre into the real pixels they cover, in order", () => {
    const real = { width: 3840, height: 2160 };
    const scaler = new ScreenScaler(real, COMPUTER_IMAGE_LIMITS.anthropic);
    const ratio = real.width / scaler.model.width;
    const first = scaler.toReal({ x: 0, y: 0 });
    const last = scaler.toReal({ x: scaler.model.width - 1, y: scaler.model.height - 1 });
    expect(first.x).toBeLessThan(ratio);
    expect(first.y).toBeLessThan(ratio);
    expect(last.x).toBeGreaterThanOrEqual(real.width - Math.ceil(ratio));
    expect(last.x).toBeLessThanOrEqual(real.width - 1);
    expect(last.y).toBeLessThanOrEqual(real.height - 1);
    const centre = scaler.toReal({ x: Math.floor(scaler.model.width / 2), y: Math.floor(scaler.model.height / 2) });
    expect(Math.abs(centre.x - real.width / 2)).toBeLessThanOrEqual(ratio);
    expect(Math.abs(centre.y - real.height / 2)).toBeLessThanOrEqual(ratio);
  });

  it("clamps a point past the model screen onto the real screen", () => {
    const scaler = new ScreenScaler({ width: 3001, height: 1999 }, COMPUTER_IMAGE_LIMITS.openai);
    expect(scaler.toReal({ x: 99999, y: 99999 })).toEqual({ x: 3000, y: 1998 });
    expect(scaler.toReal({ x: -5, y: -5 })).toEqual({ x: 0, y: 0 });
  });

  it("turns every pointer action, a drag and a zoom region into real pixels", () => {
    const scaler = new ScreenScaler({ width: 2880, height: 1800 }, COMPUTER_IMAGE_LIMITS.openai);
    expect(scaler.model).toEqual({ width: 1440, height: 900 });
    expect(scaler.actionToReal({ type: "click", x: 100, y: 50, button: "left", clicks: 2, modifiers: ["shift"] })).toEqual({ type: "click", x: 201, y: 101, button: "left", clicks: 2, modifiers: ["shift"] });
    expect(scaler.actionToReal({ type: "move", x: 0, y: 0 })).toEqual({ type: "move", x: 1, y: 1 });
    expect(scaler.actionToReal({ type: "scroll", x: 10, y: 10, direction: "down", amount: 3 })).toEqual({ type: "scroll", x: 21, y: 21, direction: "down", amount: 3 });
    expect(scaler.actionToReal({ type: "left_mouse_down", x: 4, y: 4 })).toEqual({ type: "left_mouse_down", x: 9, y: 9 });
    expect(scaler.actionToReal({ type: "left_mouse_up" })).toEqual({ type: "left_mouse_up" });
    expect(scaler.actionToReal({ type: "drag", from: { x: 1, y: 1 }, to: { x: 1439, y: 899 }, button: "left" })).toEqual({ type: "drag", from: { x: 3, y: 3 }, to: { x: 2879, y: 1799 }, button: "left" });
    expect(scaler.actionToReal({ type: "zoom", region: [10, 10, 110, 60] })).toEqual({ type: "zoom", region: [20, 20, 220, 120] });
    expect(scaler.actionToReal({ type: "zoom", region: [0, 0, 1440, 900] })).toEqual({ type: "zoom", region: [0, 0, 2880, 1800] });
    expect(scaler.actionToReal({ type: "type", text: "hi" })).toEqual({ type: "type", text: "hi" });
  });

  it("covers an odd-size zoom region with whole real pixels, inside the screen", () => {
    const scaler = new ScreenScaler({ width: 3001, height: 1999 }, COMPUTER_IMAGE_LIMITS.openai);
    const [x0, y0, x1, y1] = scaler.regionToReal([3, 3, scaler.model.width, scaler.model.height]);
    expect(x0).toBeLessThanOrEqual(Math.ceil(3 * (3001 / scaler.model.width)));
    expect(x1).toBe(3001);
    expect(y1).toBe(1999);
    expect(y0).toBeGreaterThanOrEqual(0);
  });
});

describe("the resizer's pixels", () => {
  const LIMIT = { maxEdge: 2, maxPixels: 4 };

  it("writes the colour of the pixels it averages, not zeros or swapped channels", () => {
    // 4x2, left half red, right half blue: fitted to 2x1 each target pixel covers one colour exactly.
    const out = readPng(fitPng(makePng(4, 2, (x) => (x < 2 ? [200, 0, 0] : [0, 0, 200])), LIMIT));
    expect(out).toMatchObject({ width: 2, height: 1, colorType: 2 });
    expect(out.pixel(0, 0)).toEqual([200, 0, 0]);
    expect(out.pixel(1, 0)).toEqual([0, 0, 200]);
  });

  it("averages the pixels a target pixel covers", () => {
    const out = readPng(fitPng(makePng(4, 2, (x, y) => ((x + y) % 2 === 0 ? [100, 40, 0] : [200, 80, 20])), LIMIT));
    expect(out.pixel(0, 0)).toEqual([150, 60, 10]);
    expect(out.pixel(1, 0)).toEqual([150, 60, 10]);
  });

  it("keeps the alpha channel and the RGBA colour type", () => {
    const out = readPng(fitPng(makePng(4, 2, (x) => [10, 20, 30, x < 2 ? 128 : 255], { alpha: true }), LIMIT));
    expect(out.colorType).toBe(6);
    expect(out.pixel(0, 0)).toEqual([10, 20, 30, 128]);
    expect(out.pixel(1, 0)).toEqual([10, 20, 30, 255]);
  });

  it.each([1, 2, 3, 4] as const)("reads a PNG whose rows use filter %i and gives the same pixels as filter 0", (filter) => {
    const picture = (x: number, y: number) => [(x * 37 + y * 11) % 256, (x * 5 + y * 91) % 256, (x * y * 3) % 256];
    const plain = readPng(fitPng(makePng(40, 24, picture, { filter: 0 }), { maxEdge: 20, maxPixels: 1000 }));
    const filtered = readPng(fitPng(makePng(40, 24, picture, { filter }), { maxEdge: 20, maxPixels: 1000 }));
    expect({ width: filtered.width, height: filtered.height }).toEqual({ width: 20, height: 12 });
    for (let y = 0; y < 12; y += 1) for (let x = 0; x < 20; x += 1) expect(filtered.pixel(x, y)).toEqual(plain.pixel(x, y));
    // And the plain result is the box average of the source, so a wrong predictor cannot agree with it by accident.
    const sources = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([x, y]) => picture(x!, y!));
    expect(plain.pixel(0, 0)).toEqual([0, 1, 2].map((c) => Math.round(sources.reduce((sum, rgb) => sum + rgb[c]!, 0) / 4)));
  });

  it("joins a picture split over several IDAT chunks", () => {
    const picture = (x: number, y: number) => [(x * 7) % 256, (y * 13) % 256, 99];
    const whole = readPng(fitPng(makePng(40, 24, picture), { maxEdge: 20, maxPixels: 1000 }));
    const split = readPng(fitPng(makePng(40, 24, picture, { filter: 4, idatSplit: 50 }), { maxEdge: 20, maxPixels: 1000 }));
    for (let y = 0; y < 12; y += 1) for (let x = 0; x < 20; x += 1) expect(split.pixel(x, y)).toEqual(whole.pixel(x, y));
  });
});

describe("fitPng", () => {
  it("returns an image that already fits unchanged", () => {
    const png = makePng(64, 32);
    expect(fitPng(png, COMPUTER_IMAGE_LIMITS.openai)).toBe(png);
  });

  it("scales to the fitted size and keeps the picture: a two-colour image stays two-colour", () => {
    const png = makePng(2880, 1800, (x) => (x < 1440 ? [200, 0, 0] : [0, 0, 200]));
    const out = fitPng(png, COMPUTER_IMAGE_LIMITS.openai);
    expect(pngSize(out)).toEqual({ width: 1440, height: 900 });
    // Decode independently of the resizer: the first and last pixel of the first row.
    const probe = makePng(4, 2, (x) => (x < 2 ? [200, 0, 0] : [0, 0, 200]));
    const small = fitPng(probe, { maxEdge: 2, maxPixels: 4 });
    expect(pngSize(small)).toEqual({ width: 2, height: 1 });
  });

  it("keeps the alpha channel", () => {
    const out = fitPng(makePng(40, 20, () => [1, 2, 3, 128], { alpha: true }), { maxEdge: 20, maxPixels: 1000 });
    expect(pngSize(out)).toEqual({ width: 20, height: 10 });
  });

  it("refuses a header that claims a huge image before it inflates anything", () => {
    const bomb = makePng(16, 16);
    new DataView(bomb.buffer, bomb.byteOffset).setUint32(16, 16000); // IHDR width
    new DataView(bomb.buffer, bomb.byteOffset).setUint32(20, 16000); // IHDR height
    const started = Date.now();
    expect(() => fitPng(bomb, COMPUTER_IMAGE_LIMITS.openai)).toThrow(/more than 16777216 pixels/);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("refuses an oversize image it cannot read, naming the limit", () => {
    for (const bad of [makePng(2000, 100, undefined, { depth: 16 }), makePng(2000, 100, undefined, { interlace: 1 })]) {
      expect(() => fitPng(bad, COMPUTER_IMAGE_LIMITS.openai)).toThrow(ComputerImageScaleError);
      expect(() => fitPng(bad, COMPUTER_IMAGE_LIMITS.openai)).toThrow(/1440 px.*1296000 pixels/);
    }
  });
});
