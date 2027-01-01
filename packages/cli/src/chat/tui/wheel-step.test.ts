import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sanitizeTuiPreferences } from "./preferences.js";
import { resolveTuiSlash } from "./slash.js";
import { rowsForPace, scrollSpeedIn, usualRows, WheelRows } from "./wheel-step.js";

describe("the rows for a report of the wheel", () => {
  const terminals = {
    iTerm2: { TERM: "xterm-256color", TERM_PROGRAM: "iTerm.app" },
    "Terminal of the Mac": { TERM: "xterm-256color", TERM_PROGRAM: "Apple_Terminal" },
    Ghostty: { TERM: "xterm-ghostty", TERM_PROGRAM: "ghostty" },
    Alacritty: { TERM: "alacritty" },
    "one that says nothing": { TERM: "xterm-256color" },
    none: {},
  };

  it("are snappy three-row baseline across modern terminals and platforms", () => {
    for (const [name, env] of Object.entries(terminals))
      for (const platform of ["darwin", "linux"] as const)
        for (const onlyWheels of [true, false])
          expect(
            usualRows(env, platform, () => onlyWheels),
            `${name}, ${platform}`,
          ).toBe(3);
  });

  it("never ask in iTerm2, over ssh or in tmux which devices there are", () => {
    const devices = vi.fn(() => true);
    const gnome = { TERM: "xterm-256color", VTE_VERSION: "7600" };
    const konsole = { TERM: "xterm-256color", KONSOLE_VERSION: "250800" };
    expect(usualRows(terminals.iTerm2, "darwin", devices)).toBe(3);
    // What the terminal that started this one has left behind says nothing.
    expect(usualRows({ ...gnome, ...konsole, ...terminals.iTerm2 }, "linux", devices)).toBe(3);
    expect(usualRows({ ...gnome, ...terminals.Ghostty }, "linux", devices)).toBe(3);
    expect(usualRows({ ...konsole, ...terminals.Alacritty }, "linux", devices)).toBe(3);
    for (const between of [
      { SSH_CONNECTION: "a b c d" },
      { SSH_TTY: "/dev/pts/1" },
      { TMUX: "x" },
      { STY: "x" },
      { LC_TERMINAL: "iTerm2" },
    ])
      for (const terminal of [gnome, konsole])
        expect(usualRows({ ...terminal, ...between }, "linux", devices)).toBe(3);
    expect(devices).not.toHaveBeenCalled();
  });

  it("are three where fingers have to go as far as a notch for one", () => {
    for (const [env, platform] of [
      [{ TERM_PROGRAM: "vscode" }, "darwin"],
      [{}, "win32"],
      [{ WT_SESSION: "a-window" }, "linux"],
      [{ TERM: "xterm-256color", KONSOLE_VERSION: "250800" }, "linux"],
      [{ TERM: "xterm", XTERM_VERSION: "XTerm(395)" }, "linux"],
      [{ TERM: "rxvt-unicode-256color" }, "linux"],
      [{ TERM: "st-256color" }, "linux"],
    ] as const)
      expect(
        usualRows(env, platform, () => false),
        JSON.stringify(env),
      ).toBe(3);
  });

  it("are three in a terminal with one for a notch and for a row of the fingers, only where there is nothing but a wheel", () => {
    for (const env of [
      { TERM: "xterm-256color", VTE_VERSION: "7600" },
      // GNOME Terminal that was started out of a Konsole.
      { TERM: "xterm-256color", VTE_VERSION: "7600", KONSOLE_VERSION: "250800" },
      { TERM: "xterm-kitty", KITTY_WINDOW_ID: "1" },
      { TERM: "foot" },
      { TERM: "xterm-256color", TERM_PROGRAM: "WezTerm" },
    ]) {
      expect(
        usualRows(env, "linux", () => true),
        JSON.stringify(env),
      ).toBe(3);
      expect(
        usualRows(env, "linux", () => false),
        JSON.stringify(env),
      ).toBe(3);
    }
  });

  it("can be set by the person, from 1 to 10", () => {
    expect(sanitizeTuiPreferences({ scrollSpeed: 5 }).scrollSpeed).toBe(5);
    expect(sanitizeTuiPreferences({ scrollSpeed: null }), "what is usual again").toEqual({
      scrollSpeed: null,
    });
    for (const wrong of [0, 11, 2.5, "3", -1, Number.NaN]) {
      expect(scrollSpeedIn(wrong)).toBeUndefined();
      expect(sanitizeTuiPreferences({ scrollSpeed: wrong })).toEqual({});
    }
  });
});

it("the command takes a number from 1 to 10, and what it does not know changes nothing", () => {
  expect(resolveTuiSlash("/scroll-speed")).toEqual({ kind: "scrollSpeed" });
  for (const [typed, speed] of [
    ["7", 7],
    ["10", 10],
    ["Usual", "usual"],
    ["status", "status"],
  ] as const)
    expect(resolveTuiSlash(`/scroll-speed ${typed}`)).toEqual({ kind: "scrollSpeed", speed });
  for (const wrong of ["0", "11", "3.5", "-1", "fast", "3 4", "1e1"])
    expect(resolveTuiSlash(`/scroll-speed ${wrong}`), wrong).toMatchObject({
      kind: "usage",
      command: "/scroll-speed",
    });
  expect(resolveTuiSlash("/scroll-speed --json")).toEqual({
    kind: "passthrough",
    text: "/scroll-speed --json",
  });
});

describe("the rows for one picture", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());
  const chat = (rows = 40) => {
    const given: number[] = [];
    let now = 1000;
    const wheel = new WheelRows(
      (moved) => void given.push(moved),
      () => rows,
      () => now,
    );
    const pass = (ms: number): void => {
      now += ms;
      vi.advanceTimersByTime(ms);
    };
    const report = (moved: number, count = 1): void => {
      for (let i = 0; i < count; i += 1) wheel.add(moved);
    };
    return { given, wheel, pass, report };
  };

  it("go at once, are added up while one is drawn, and end when the fingers do", () => {
    const { given, pass, report } = chat();
    report(1);
    expect(given).toEqual([1]);
    pass(3);
    report(1, 4);
    expect(given).toEqual([1]);
    pass(13);
    expect(given).toEqual([1, 4]);
    pass(1000);
    expect(given, "nothing moves any more").toEqual([1, 4]);
  });

  it("are one for each report of a slow finger, whatever the pauses", () => {
    for (const gap of [17, 45, 75, 100, 240, 1000]) {
      const { given, pass, report } = chat();
      for (let i = 0; i < 12; i += 1) {
        report(-1);
        pass(gap);
      }
      expect(given, `${gap} ms`).toEqual(Array.from({ length: 12 }, () => -1));
    }
  });

  it("take up and down together", () => {
    const { given, pass, report } = chat();
    report(1);
    report(1, 3);
    report(-1, 5);
    pass(20);
    expect(given).toEqual([1, -2]);
  });

  it("are never more than half of the window, and the rest is not made up for later", () => {
    const { given, pass, report } = chat(21);
    report(1);
    report(1, 60);
    pass(16);
    pass(1000);
    expect(given).toEqual([1, 10]);
  });

  it("are not wanted any more when somebody goes elsewhere", () => {
    const { given, wheel, pass, report } = chat();
    report(1, 5);
    wheel.forget();
    pass(100);
    expect(given).toEqual([1]);
  });
});

describe("a swipe that still runs when a key sets the place", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());
  /** The rows that the chat goes, and what sends reports with a pause behind each. */
  const chat = () => {
    let [now, rows] = [1000, 0];
    const wheel = new WheelRows(
      (moved) => void (rows += moved),
      () => 40,
      () => now,
    );
    const pass = (ms: number): void => {
      for (let i = 0; i < ms; i += 1) {
        now += 1;
        vi.advanceTimersByTime(1);
      }
    };
    /** Omega does something else, and nothing is looked at. */
    const isBusy = (ms: number): void => void (now += ms);
    const swipe = (gaps: readonly number[], moved = 1): void => {
      for (const gap of gaps) {
        wheel.add(moved);
        pass(gap);
      }
    };
    /** What moved since it was last asked, with all that was still to come. */
    const went = (): number => {
      pass(20);
      const all = rows;
      rows = 0;
      return all;
    };
    return { wheel, pass, isBusy, swipe, went };
  };
  const times = (count: number, gap: number): number[] => Array.from({ length: count }, () => gap);
  /** The fingers are up, and what comes gets slower and slower. */
  const runOut = [
    ...times(6, 10),
    11,
    12,
    13,
    14,
    16,
    17,
    21,
    24,
    27,
    33,
    41,
    50,
    66,
    84,
    120,
    170,
  ];

  it("moves nothing any more, however long it runs on", () => {
    const { wheel, swipe, went } = chat();
    swipe(times(30, 10));
    expect(went()).toBe(30);
    swipe(times(30, 10));
    wheel.settle();
    went();
    swipe(runOut);
    expect(went()).toBe(0);
  });

  it("moves nothing either when Omega was busy meanwhile, whether the reports waited together or not", () => {
    for (const busy of [30, 70, 150, 400])
      for (const gap of [10, 40])
        for (const waited of [0, Math.floor(busy / gap)]) {
          const { wheel, isBusy, swipe, went } = chat();
          swipe(times(30, 10));
          wheel.settle();
          went();
          swipe(times(5, gap));
          isBusy(busy);
          swipe([...times(waited, 0), ...times(20, gap)]);
          expect(went(), `${busy} ms, then ${waited} at once, one each ${gap} ms`).toBe(0);
        }
  });

  it("is over when the fingers rest", () => {
    for (const rest of [200, 215, 5000]) {
      const { wheel, pass, swipe, went } = chat();
      swipe(times(30, 10));
      wheel.settle();
      went();
      swipe(times(20, 10));
      pass(rest - 10);
      swipe(times(5, 17));
      expect(went(), `${rest} ms`).toBe(5);
    }
  });

  it("is over with the first report in the other direction", () => {
    const { wheel, swipe, went } = chat();
    swipe(times(30, 10));
    wheel.settle();
    went();
    swipe(times(4, 10), -1);
    expect(went()).toBe(-4);
    swipe(times(4, 10));
    expect(went()).toBe(4);
  });

  it("does not hold a swipe that begins after a key that nothing ran before", () => {
    for (const before of [0, 1]) {
      const { wheel, pass, swipe, went } = chat();
      swipe(times(before, 10));
      pass(200);
      went();
      wheel.settle();
      swipe(times(5, 17));
      expect(went()).toBe(5);
    }
  });

  it("holds a new swipe that follows at once for a few reports, not for the whole of it", () => {
    for (const rest of [90, 120, 180])
      for (const gap of [8, 17]) {
        const { wheel, swipe, went } = chat();
        swipe(times(30, 10));
        wheel.settle();
        went();
        swipe([...times(9, 12), rest]);
        const count = Math.ceil(200 / gap);
        swipe(times(count, gap));
        expect(went(), `${rest} ms of rest, then one each ${gap} ms`).toBeGreaterThanOrEqual(
          count - 5,
        );
      }
  });

  /** The last waits of real run-outs of a trackpad, counted into reports. */
  const thin = [
    [33, 67, 184, 132, 168, 133, 150, 233, 283],
    [83, 100, 100, 116, 117, 117, 150, 283],
    [33, 34, 33, 33, 50, 67, 83, 250],
    [134, 100, 100, 200, 267, 167, 233, 133, 167],
    [84, 100, 100, 117, 100, 117, 150, 183, 416],
  ];

  it("moves nothing at the thin end of a real run-out, and a report that comes alone moves nothing later either", () => {
    for (const waits of thin) {
      const { wheel, pass, swipe, went } = chat();
      swipe(times(30, 10));
      wheel.settle();
      went();
      swipe([...times(10, 12), ...waits]);
      pass(5000);
      expect(went(), waits.join(" ")).toBe(0);
    }
  });

  it("loses no row of a new swipe behind a rest", () => {
    for (const rest of [200, 260, 480, 700])
      for (const gap of [8, 17, 36, 60]) {
        const { wheel, swipe, went } = chat();
        swipe(times(30, 10));
        wheel.settle();
        went();
        swipe([...times(20, 10), rest, ...times(20, gap)]);
        expect(went(), `${rest} ms, then one each ${gap} ms`).toBe(20);
      }
  });

  it("loses no row either of short strokes one behind the other, with the end of a run-out between them", () => {
    const end = [16, 18, 20, 23, 26, 29, 33, 37, 41, 46, 52, 58, 90];
    const { wheel, swipe, went } = chat();
    swipe(times(30, 10));
    wheel.settle();
    went();
    swipe([...times(6, 10), ...end]);
    expect(went()).toBe(0);
    for (let stroke = 0; stroke < 4; stroke += 1) swipe([...times(12, 10), ...end]);
    expect(went()).toBe(4 * (12 + end.length));
  });

  it("does not hold a new swipe behind a rest in which Omega was busy", () => {
    for (const [busy, free] of [
      [8, 8],
      [22, 8],
      [45, 15],
      [70, 30],
      [150, 100],
    ] as const)
      for (const rest of [300, 500, 800]) {
        const { wheel, pass, isBusy, swipe, went } = chat();
        for (let at = 0; at < 2000; at += busy + free) {
          isBusy(busy);
          swipe([...times(Math.floor(busy / 10), 0), ...times(Math.ceil(free / 10), 10)]);
        }
        wheel.settle();
        went();
        swipe(times(11, 9));
        for (let at = 0; at < rest; at += busy + free) {
          isBusy(busy);
          pass(free);
        }
        let sent = 0;
        for (let at = 0; at < 1000; at += busy + free) {
          isBusy(busy);
          for (; sent * 17 <= at; sent += 1) wheel.add(1);
          pass(free);
        }
        expect(went(), `${busy} of ${busy + free} ms, ${rest} ms`).toBeGreaterThan(20);
      }
  });

  it("holds also when the key is the first thing that Omega reads after it stood still", () => {
    for (const stop of [150, 210, 600, 3000]) {
      const { wheel, isBusy, swipe, went } = chat();
      swipe(times(30, 10));
      went();
      isBusy(stop);
      wheel.settle();
      swipe([...times(20, 0), ...times(20, 10)]);
      expect(went(), `${stop} ms`).toBe(0);
    }
  });

  it("goes on after two seconds when the reports come evenly for so long", () => {
    for (const gap of [17, 25, 60, 110]) {
      const { wheel, swipe, went } = chat();
      swipe(times(10, gap));
      wheel.settle();
      went();
      swipe(times(Math.floor(1900 / gap), gap));
      expect(went(), `one each ${gap} ms, before`).toBe(0);
      swipe(times(Math.ceil(200 / gap) + 10, gap));
      expect(went(), `one each ${gap} ms, after`).toBeGreaterThanOrEqual(10);
    }
  });

  it("is not over with one report the other way", () => {
    const { wheel, swipe, went } = chat();
    swipe(times(30, 10));
    wheel.settle();
    went();
    swipe(times(10, 10));
    swipe([10], -1);
    expect(went()).toBe(-1);
    swipe(times(20, 10));
    expect(went()).toBe(0);
  });

  it("does not take it for a rest when the terminal holds its reports back for a moment", () => {
    for (const held of [60, 100, 180]) {
      const { wheel, swipe, went } = chat();
      swipe(times(30, 10));
      wheel.settle();
      went();
      swipe([...times(5, 10), held, ...times(held / 10, 0), ...times(20, 10)]);
      expect(went(), `${held} ms`).toBe(0);
    }
  });
});

describe("a hard flick", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());
  /** Plays reads of the terminal, each with so many reports, and says what was drawn when. */
  const play = (reads: readonly (readonly [at: number, reports: number])[], { rows = 1, isUsual = true, window = 60 } = {}) => {
    const drawn: { readonly at: number; readonly rows: number }[] = [];
    let now = 1000;
    const wheel = new WheelRows((moved) => void drawn.push({ at: now - 1000, rows: moved }), () => window, () => now);
    const last = reads.at(-1)![0];
    for (let ms = 0; ms <= last + 1000; ms += 1) {
      for (const [at, reports] of reads) if (at === ms) for (let one = 0; one < reports; one += 1) wheel.add(rows, isUsual);
      now += 1;
      vi.advanceTimersByTime(1);
    }
    return { drawn, went: drawn.reduce((sum, { rows: moved }) => sum + moved, 0), last };
  };
  /** As iTerm2 sends it: one report for a row, in a group for each picture of the screen, fewer and fewer. */
  const flick = (peak: number, ms = 1200): [number, number][] =>
    Array.from({ length: Math.floor(ms / 17) }, (_, at) => [at * 17, Math.max(1, Math.round(peak * (1 - (at * 17) / ms) ** 2))]);
  const sent = (reads: readonly (readonly [number, number])[]): number => reads.reduce((sum, [, reports]) => sum + reports, 0);

  it("leaves nothing behind: 100 reports in a second are a picture for each 16 ms at the most, and the last one follows at once", () => {
    const { drawn, went, last } = play(Array.from({ length: 100 }, (_, at) => [at * 10, 1] as const));
    expect(went, "whoever reads along goes a row for a report").toBe(100);
    expect(drawn.length).toBeLessThanOrEqual(64);
    expect(drawn.at(-1)!.at - last).toBeLessThanOrEqual(17);
    for (const [at, { at: when }] of drawn.entries()) if (at > 0) expect(when - drawn[at - 1]!.at).toBeGreaterThanOrEqual(16);
  });

  it("goes up to four times as far as its reports on a hard flick, and a slow swipe stays at baseline", () => {
    const hard = flick(14);
    expect(play(hard).went).toBeGreaterThan(1.6 * sent(hard));
    expect(play(hard).went).toBeLessThanOrEqual(4 * sent(hard));
    const slow = flick(2);
    expect(play(slow).went).toBe(sent(slow));
  });

  it("begins and ends without a jump, and does not run on", () => {
    const { drawn, last } = play(flick(14));
    for (const [at, { rows }] of drawn.entries()) if (at > 0) expect(Math.abs(rows - drawn[at - 1]!.rows)).toBeLessThanOrEqual(30);
    expect(drawn.slice(-8).every(({ rows }) => rows === 1), "row by row at the end").toBe(true);
    expect(drawn.at(-1)!.at - last).toBeLessThanOrEqual(17);
  });

  it("never goes more than half of the window in a picture", () => {
    expect(Math.max(...play([[0, 1], [16, 32], [32, 32], [48, 32]], { window: 40 }).drawn.map(({ rows }) => rows))).toBe(20);
  });

  it("respects explicit user speed without acceleration, and accelerates the 3-row usual baseline on hard flicks", () => {
    const hard = flick(14);
    expect(play(hard, { isUsual: false, window: 1000 }).went).toBe(sent(hard));
    expect(play(hard, { rows: 3, isUsual: false, window: 1000 }).went).toBe(3 * sent(hard));
    const accelerated = play(hard, { rows: 3, isUsual: true, window: 1000 }).went;
    expect(accelerated).toBeGreaterThan(3 * sent(hard));
    expect(accelerated).toBeLessThanOrEqual(12 * sent(hard));
  });

  it("is no flick when Omega stood still and the reports only waited", () => {
    expect(play([[0, 1], [10, 1], [20, 1], [420, 40]], { window: 1000 }).went).toBe(43);
  });

  it("grows evenly with the pace from 1x to 4x", () => {
    expect([0, 45, 90].map(rowsForPace)).toEqual([1, 1, 1]);
    expect(rowsForPace(170)).toBeCloseTo(2);
    expect(rowsForPace(250)).toBeCloseTo(3);
    expect([330, 5000].map(rowsForPace)).toEqual([4, 4]);
  });
});
