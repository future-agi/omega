import { inflateRawSync } from "node:zlib";
import { STAR_DATA } from "./start-star-data.js";

/**
 * The star of the start: Future AGI's mark in the dark, drawn with block signs in the colours of the terminal. It is stored at rest
 * (start-star-data.ts). In motion dust falls in and becomes the star, then a spark runs once round the ribbon and stays at the upper
 * tip. No React and no clock here: {@link createStar} gives the rows for any moment.
 */
export type StarSize = "large" | "small";
export type Rgb = readonly [number, number, number];

export interface StarLook {
  readonly size: StarSize;
  /** The terminal's own background, when it has said it: only then the glow round the star is drawn, or it would stand in a box. */
  readonly ground?: Rgb;
  readonly isLight: boolean;
  /** 2 x 3 points in a cell where the terminal is known to draw these signs itself, else 2 x 2, which every font has. */
  readonly signs: "sixths" | "quarters";
  readonly colours: "all" | "256";
}

export interface Star {
  readonly columns: number;
  readonly rows: number;
  /** The rows at `seconds` since the motion began. From {@link STAR_RESTS_AT} on nothing changes any more. */
  readonly at: (seconds: number) => readonly string[];
}

export const STAR_CELLS: Readonly<
  Record<StarSize, { readonly columns: number; readonly rows: number }>
> = {
  large: { columns: 46, rows: 21 },
  small: { columns: 29, rows: 13 },
};

/** The dust has become the star; from here on only the spark moves. */
const ARRIVED_AT = 1.6;
/** A quiet sky, before the light is born: what stands there while the chat loads. */
export const STAR_WAITS_AT = -0.3;
export const STAR_RESTS_AT = 6.6;

/** Half the height of the star, in half rows. */
const REACH: Readonly<Record<StarSize, number>> = { large: 16, small: 10 };
/** The stored colours hold 2 x 6 points for each cell. */
const STORED = 6;
const TURN = 200;
const QUARTERS = [..." ▘▝▀▖▌▞▛▗▚▐▜▄▙▟█"];
const SIXTHS = Array.from({ length: 64 }, (_, bits) =>
  bits === 0
    ? " "
    : bits === 63
      ? "█"
      : bits === 21
        ? "▌"
        : bits === 42
          ? "▐"
          : String.fromCodePoint(0x1fb00 + bits - 1 - (bits > 21 ? 1 : 0) - (bits > 42 ? 1 : 0)),
);
/** The bit of a braille sign for each of its 2 x 4 points, row by row. */
const DOT = [1, 8, 2, 16, 4, 32, 64, 128];
const DUST: readonly Rgb[] = [
  [158, 122, 255],
  [107, 158, 255],
  [102, 230, 255],
  [235, 242, 255],
];
const NONE = -1;

const clamp = (x: number): number => (x < 0 ? 0 : x > 1 ? 1 : x);
const smooth = (x: number): number => {
  const y = clamp(x);
  return y * y * (3 - 2 * y);
};
const ease = (x: number): number => 1 - (1 - clamp(x)) ** 3;
const bell = (x: number, width: number): number => Math.exp(-((x / width) ** 2));

/** The same row of numbers at every start: the same stars, the same dust. */
function dice(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The nearest of the 240 fixed colours of a terminal with 256. */
function of256(colour: number): number {
  const r = colour >> 16,
    g = (colour >> 8) & 255,
    b = colour & 255;
  const step = (v: number): number =>
    v < 48 ? 0 : v < 115 ? 1 : Math.min(5, Math.round((v - 35) / 40));
  const level = (s: number): number => (s === 0 ? 0 : 55 + 40 * s);
  const cube = [step(r), step(g), step(b)] as const;
  const grey = Math.max(0, Math.min(23, Math.round(((r + g + b) / 3 - 8) / 10)));
  const far = (x: number, y: number, z: number): number =>
    (r - x) ** 2 + (g - y) ** 2 + (b - z) ** 2;
  return far(level(cube[0]), level(cube[1]), level(cube[2])) <=
    far(8 + 10 * grey, 8 + 10 * grey, 8 + 10 * grey)
    ? 16 + 36 * cube[0] + 6 * cube[1] + cube[2]
    : 232 + grey;
}

export function createStar(look: StarLook): Star {
  const { columns, rows } = STAR_CELLS[look.size];
  const high = look.signs === "sixths" ? 3 : 2;
  const inCell = 2 * high;
  const wide = columns * 2;
  const packed = STAR_DATA[`${look.size}${look.isLight ? "Light" : "Dark"}`];
  const data = inflateRawSync(Buffer.from(packed, "base64"));
  const plane = wide * rows * STORED;
  const ground = look.colours === "all" ? look.ground : undefined;
  // What the edge of the star is mixed with where the ground is not known.
  const under = ground ?? (look.isLight ? [255, 255, 255] : [22, 22, 26]);

  // The stored points of each point that is drawn.
  const points = wide * rows * high;
  const cover = new Float32Array(points),
    red = new Float32Array(points),
    green = new Float32Array(points),
    blue = new Float32Array(points);
  const round = new Uint8Array(points),
    takes = new Float32Array(points);
  const pathX = new Float32Array(TURN),
    pathY = new Float32Array(TURN),
    pathOf = new Float32Array(TURN);
  const each = STORED / high;
  for (let y = 0; y < rows * high; y++) {
    for (let x = 0; x < wide; x++) {
      const to = y * wide + x;
      let sum = 0;
      for (let j = 0; j < each; j++) {
        const from = (y * each + j) * wide + x,
          c = data[from]! / 255;
        if (c === 0) continue;
        if (sum === 0) round[to] = data[from + 4 * plane]!;
        sum += c;
        red[to]! += data[from + plane]! * c;
        green[to]! += data[from + 2 * plane]! * c;
        blue[to]! += data[from + 3 * plane]! * c;
        takes[to]! += (data[from + 5 * plane]! / 255) * 2.4 * c;
      }
      if (sum === 0) continue;
      cover[to] = smooth((sum / each - 0.2) / 0.6); // a point that the star only touches stays ground: a pale square at a tip is no light
      red[to]! /= sum;
      green[to]! /= sum;
      blue[to]! /= sum;
      takes[to]! /= sum;
      const at = round[to]!,
        weight = takes[to]! ** 2;
      pathX[at]! += (x + 0.5) * weight;
      pathY[at]! += ((y + 0.5) / high) * 2 * weight;
      pathOf[at]! += weight;
    }
  }
  const glowOf = (x: number, half: number, i: number): number =>
    data[6 * plane + i * columns * rows * 2 + half * columns + x]! / 255;

  const random = dice(11);
  const middleX = columns / 2,
    middleY = rows,
    reach = REACH[look.size];
  const stars = Array.from({ length: Math.round(columns * rows * 0.075) }, () => {
    const x = random() * columns,
      y = random() * rows;
    const edge =
      Math.min(1, Math.min(x, columns - x) / 5) * Math.min(1, Math.min(y, rows - y) / 2 + 0.25);
    return { x, y, light: (0.18 + 0.6 * random() ** 2) * edge };
  });
  const isStar = new Uint8Array(columns * rows);
  for (let i = 0; i < points; i++)
    if (cover[i]! > 0.02) isStar[Math.floor(i / wide / high) * columns + ((i % wide) >> 1)] = 1;
  const body: number[] = [];
  for (let i = 0; i < points; i++) if (cover[i]! > 0.5) body.push(i);
  const dust = Array.from({ length: look.size === "large" ? 560 : 300 }, () => {
    const at = body[Math.floor(random() * body.length)]!;
    return {
      x: ((at % wide) + random()) / 2 - middleX,
      y: ((Math.floor(at / wide) + random()) / high) * 2 - middleY,
      spin: 1.6 + 2.2 * random(),
      start: 1.5 + 1.7 * random(),
      late: 0.28 * random(),
      colour: DUST[Math.floor(random() ** 1.3 * DUST.length)]!,
    };
  });

  const sign = new Array<string>(columns * rows).fill(" ");
  const ink = new Int32Array(columns * rows).fill(NONE),
    paper = new Int32Array(columns * rows).fill(NONE);
  const drawn = new Array<string>(rows).fill("");
  const isOld = new Uint8Array(rows).fill(1);
  const r = new Float32Array(inCell),
    g = new Float32Array(inCell),
    b = new Float32Array(inCell),
    seenOf = new Float32Array(inCell);
  const signs = high === 3 ? SIXTHS : QUARTERS;
  let last = NONE;

  // Steps of three: the eye sees no difference, and neighbours of one colour need no code of their own.
  const pack = (x: number, y: number, z: number): number =>
    (Math.min(255, Math.round(x / 3) * 3) << 16) |
    (Math.min(255, Math.round(y / 3) * 3) << 8) |
    Math.min(255, Math.round(z / 3) * 3);
  const set = (cell: number, s: string, i: number, p: number): void => {
    if (sign[cell] === s && ink[cell] === i && paper[cell] === p) return;
    sign[cell] = s;
    ink[cell] = i;
    paper[cell] = p;
    isOld[Math.floor(cell / columns)] = 1;
  };

  interface Moment {
    readonly seen: number;
    readonly air: number;
    readonly core: number;
    readonly coreWidth: number;
    readonly spark: number;
    readonly power: number;
    readonly sparkX: number;
    readonly sparkY: number;
  }
  const momentAt = (t: number): Moment => {
    const spark = 0.25 + smooth((t - 1.2) / 5.2);
    const power = smooth((t - 1) / 0.4) * (1 - 0.65 * smooth((t - 5) / 1.5));
    let at = Math.round(spark * TURN) % TURN;
    while (pathOf[at] === 0) at = (at + 1) % TURN;
    return {
      seen: smooth((t - 0.63) / 0.82),
      air: 1,
      spark: spark % 1,
      power,
      core: t > ARRIVED_AT ? 0 : 1.6 * bell(t - 0.82, 0.24) + 0.9 * bell(t - 0.12, 0.16),
      coreWidth: 46 - 26 * clamp(t / 1.5),
      sparkX: pathX[at]! / pathOf[at]! / 2,
      sparkY: pathY[at]! / pathOf[at]!,
    };
  };

  /** Light on the ground of the terminal: it adds on a dark one, and colours a light one. */
  const lit = (colour: number, glow: number): number =>
    look.isLight ? colour * (1 - glow) : colour + (255 - colour) * glow;

  const drawCell = (cx: number, cy: number, m: Moment): void => {
    const cell = cy * columns + cx,
      hasBody = isStar[cell] === 1;
    if (!hasBody && ground === undefined) return set(cell, " ", NONE, NONE);
    let isWhole = true;
    for (let i = 0; i < inCell; i += hasBody ? 1 : inCell - 1) {
      const px = cx * 2 + (i & 1),
        py = cy * high + (i >> 1),
        at = py * wide + px;
      const x = hasBody ? (px + 0.5) / 2 : cx + 0.5,
        y = ((py + 0.5) / high) * 2;
      const half = cy * 2 + (y - cy * 2 >= 1 ? 1 : 0);
      let shine = 0;
      if (ground !== undefined && m.core > 0.004)
        shine =
          1 -
          Math.exp(
            -1.3 *
              m.core *
              Math.exp((-((x - middleX) ** 2 + (y - middleY) ** 2) / reach ** 2) * m.coreWidth),
          );
      if (ground !== undefined && m.power > 0.004) {
        const far = (x - m.sparkX) ** 2 + (y - m.sparkY) ** 2;
        if (far < 20)
          shine = 1 - (1 - shine) * (1 - 0.34 * m.power * Math.exp(-far / 3.2) * m.seen);
      }
      const own = ground === undefined ? 0 : m.seen * 0.85 + m.air * 0.15;
      const soft = look.isLight ? 0.35 : 1;
      let R = lit(
        under[0],
        ground === undefined ? 0 : 1 - (1 - glowOf(cx, half, 0) * own) * (1 - shine * 0.86 * soft),
      );
      let G = lit(
        under[1],
        ground === undefined ? 0 : 1 - (1 - glowOf(cx, half, 1) * own) * (1 - shine * 0.9 * soft),
      );
      let B = lit(
        under[2],
        ground === undefined
          ? 0
          : 1 - (1 - glowOf(cx, half, 2) * own) * (1 - shine * soft * (look.isLight ? 0.6 : 1)),
      );
      const alpha = cover[at]! * m.seen;
      if (cover[at]! > 0) {
        let away = Math.abs(round[at]! / TURN - m.spark);
        if (away > 0.5) away = 1 - away;
        const flash =
          m.power > 0 && away < 0.09
            ? 1 - Math.exp(-1.3 * m.power * takes[at]! * bell(away, 0.028))
            : 0;
        const white = look.isLight ? 222 : 255;
        R = R * (1 - alpha) + (red[at]! + (white - red[at]!) * flash) * alpha;
        G = G * (1 - alpha) + (green[at]! + (white - green[at]!) * flash) * alpha;
        B = B * (1 - alpha) + (blue[at]! + (white - blue[at]!) * flash) * alpha;
      }
      r[i] = R;
      g[i] = G;
      b[i] = B;
      seenOf[i] = alpha;
      if (alpha < 0.5) isWhole = false;
    }
    if (!hasBody || m.seen === 0) {
      if (ground === undefined) return set(cell, " ", NONE, NONE);
      // Soft light: at most an upper and a lower half.
      const end = inCell - 1;
      const up = pack(r[0]!, g[0]!, b[0]!),
        down = pack(r[end]!, g[end]!, b[end]!);
      // Nearly always one colour does, and what somebody copies from here is a blank then.
      const isEven =
        Math.abs(r[0]! - r[end]!) + Math.abs(g[0]! - g[end]!) + Math.abs(b[0]! - b[end]!) < 24;
      if (!isEven) return set(cell, "▀", up, down);
      const R = (r[0]! + r[end]!) / 2,
        G = (g[0]! + g[end]!) / 2,
        B = (b[0]! + b[end]!) / 2;
      // Where the glow ends nobody sees it any more: the ground of the terminal itself.
      const isGround =
        Math.max(Math.abs(R - ground[0]), Math.abs(G - ground[1]), Math.abs(B - ground[2])) < 5;
      return set(cell, " ", NONE, isGround ? NONE : pack(R, G, B));
    }
    if (ground === undefined && !isWhole) {
      // The ground is the terminal's own: only the points of the star are drawn, in one colour.
      let bits = 0,
        n = 0,
        R = 0,
        G = 0,
        B = 0;
      for (let i = 0; i < inCell; i++)
        if (seenOf[i]! >= 0.5 * Math.max(0.2, m.seen)) {
          bits |= 1 << i;
          n++;
          R += r[i]!;
          G += g[i]!;
          B += b[i]!;
        }
      return n === 0
        ? set(cell, " ", NONE, NONE)
        : set(cell, signs[bits]!, pack(R / n, G / n, B / n), NONE);
    }
    // The two colours and the sign that come nearest to the points: the parts are as different as they can be.
    let allR = 0,
      allG = 0,
      allB = 0;
    for (let i = 0; i < inCell; i++) {
      allR += r[i]!;
      allG += g[i]!;
      allB += b[i]!;
    }
    let best = -1,
      bits = 0,
      inkR = 0,
      inkG = 0,
      inkB = 0,
      count = 1;
    for (let mask = 1; mask < 1 << (inCell - 1); mask++) {
      let n = 0,
        R = 0,
        G = 0,
        B = 0;
      for (let i = 0; i < inCell - 1; i++)
        if (mask & (1 << i)) {
          n++;
          R += r[i]!;
          G += g[i]!;
          B += b[i]!;
        }
      const o = inCell - n;
      const worth =
        (R * R + G * G + B * B) / n + ((allR - R) ** 2 + (allG - G) ** 2 + (allB - B) ** 2) / o;
      if (worth > best + 1e-3) {
        best = worth;
        bits = mask;
        inkR = R;
        inkG = G;
        inkB = B;
        count = n;
      }
    }
    const rest = inCell - count;
    const one = pack(inkR / count, inkG / count, inkB / count),
      two = pack((allR - inkR) / rest, (allG - inkG) / rest, (allB - inkB) / rest);
    if (one === two) set(cell, " ", NONE, one);
    else set(cell, signs[bits]!, one, two);
  };

  /** A fine point on the ground; where the star stands it is behind it. */
  const drawDots = (
    list: Iterable<{
      readonly x: number;
      readonly y: number;
      readonly light: number;
      readonly colour: Rgb;
    }>,
    m: Moment,
  ): void => {
    const bits = new Map<number, { bits: number; light: number; colour: Rgb }>();
    for (const dot of list) {
      if (dot.light < 0.06 || dot.x < 0 || dot.y < 0 || dot.x >= columns || dot.y >= rows) continue;
      const cx = Math.floor(dot.x),
        cy = Math.floor(dot.y),
        cell = cy * columns + cx;
      const bit = DOT[Math.floor((dot.y - cy) * 4) * 2 + Math.floor((dot.x - cx) * 2)]!;
      const known = bits.get(cell);
      if (known === undefined) bits.set(cell, { bits: bit, light: dot.light, colour: dot.colour });
      else {
        known.bits |= bit;
        if (dot.light > known.light) {
          known.light = dot.light;
          known.colour = dot.colour;
        }
      }
    }
    for (const [cell, { bits: signBits, light, colour }] of bits) {
      const at = Math.floor(cell / columns) * high * wide + (cell % columns) * 2;
      if (
        m.seen > 0.55 &&
        (cover[at]! > 0 ||
          cover[at + 1]! > 0 ||
          cover[at + wide]! > 0 ||
          cover[at + (high - 1) * wide + 1]! > 0)
      )
        continue;
      const base = paper[cell] === NONE ? NONE : paper[cell]!;
      const under3: Rgb =
        base === NONE
          ? [under[0]!, under[1]!, under[2]!]
          : [base >> 16, (base >> 8) & 255, base & 255];
      const strong = clamp(look.isLight ? light * 1.25 : light);
      if (look.isLight && strong < 0.4) continue; // on paper so faint a point is only dirt
      const mix = (i: 0 | 1 | 2): number =>
        under3[i] * (1 - strong) +
        (look.isLight ? (colour[i] / 255) ** 2.2 * 158 : colour[i]) * strong;
      set(cell, String.fromCharCode(0x2800 + signBits), pack(mix(0), mix(1), mix(2)), base);
    }
  };

  const starsAt = (m: Moment) =>
    stars.map((star) => ({ ...star, light: star.light * m.air, colour: [200, 215, 255] as const }));
  const dustAt = (t: number, m: Moment) =>
    dust.map(({ x, y, spin, start, late, colour }) => {
      const come = ease((t - late) / 1.08);
      const far = 1 + (start - 1) * (1 - come) ** 1.3,
        turn = spin * (1 - come) ** 1.5;
      const cos = Math.cos(turn) * far,
        sin = Math.sin(turn) * far;
      return {
        x: middleX + x * cos - y * sin,
        y: (middleY + x * sin + y * cos) / 2,
        colour,
        light: (0.35 + 0.65 * come) * smooth(t / 0.35) * (1 - m.seen) * 1.15,
      };
    });

  const code = (kind: 38 | 48, colour: number): string =>
    look.colours === "all"
      ? `\u001b[${kind};2;${colour >> 16};${(colour >> 8) & 255};${colour & 255}m`
      : `\u001b[${kind};5;${of256(colour)}m`;
  const rowOf = (cy: number): string => {
    let text = "",
      i = NONE,
      p = NONE;
    for (let cx = 0; cx < columns; cx++) {
      const cell = cy * columns + cx,
        nextInk = sign[cell] === " " ? i : ink[cell]!,
        nextPaper = paper[cell]!;
      if (nextInk !== i) text += nextInk === NONE ? "\u001b[39m" : code(38, nextInk);
      if (nextPaper !== p) text += nextPaper === NONE ? "\u001b[49m" : code(48, nextPaper);
      i = nextInk;
      p = nextPaper;
      text += sign[cell]!;
    }
    return `${text}${i === NONE ? "" : "\u001b[39m"}${p === NONE ? "" : "\u001b[49m"}`;
  };

  return {
    columns,
    rows,
    at: (seconds) => {
      const t = Math.min(STAR_RESTS_AT, Math.max(STAR_WAITS_AT, seconds));
      if (t !== last) {
        const m = momentAt(t);
        const before = last >= ARRIVED_AT && t >= ARRIVED_AT ? momentAt(last) : undefined;
        const near = (x: number, y: number, { sparkX, sparkY }: Moment): boolean =>
          (x + 0.5 - sparkX) ** 2 + (y * 2 + 1 - sparkY) ** 2 < 90;
        for (let cy = 0; cy < rows; cy++)
          for (let cx = 0; cx < columns; cx++) {
            if (before === undefined || near(cx, cy, m) || near(cx, cy, before))
              drawCell(cx, cy, m);
          }
        drawDots(t < ARRIVED_AT ? [...starsAt(m), ...dustAt(t, m)] : starsAt(m), m);
        last = t;
        for (let cy = 0; cy < rows; cy++)
          if (isOld[cy] === 1) {
            drawn[cy] = rowOf(cy);
            isOld[cy] = 0;
          }
      }
      return drawn.slice();
    },
  };
}
