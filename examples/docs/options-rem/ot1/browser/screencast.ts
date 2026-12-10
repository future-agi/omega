// startScreencast and startReporter options against the fixture's /controls and /feed pages, which do
// not change unless something acts on them.
import {
  createOmegaPlaywrightBrowserToolsProvider,
  type CdpTakeoverStartOptions,
  type TakeoverScreencastFrame
} from "@omega/browser-tools-provider";

export async function main(site = "http://127.0.0.1:8080/") {
  const browser = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false });
  const second = () => new Promise((resolve) => setTimeout(resolve, 1_000));
  const stream = async (options: Omit<CdpTakeoverStartOptions, "onFrame">) => {
    const frames: TakeoverScreencastFrame[] = [];
    await browser.startScreencast({ ...options, onFrame: (frame) => frames.push(frame) }); // (1)
    await second();
    await browser.stopScreencast();
    return frames;
  };
  const count = (frames: unknown[]) => (frames.length >= 5 ? "5 or more" : "fewer than 5");
  const lines: string[] = [];
  try {
    await browser.open({ url: new URL("/controls", site).href });
    const defaults = await stream({});
    lines.push(`defaults: ${count(defaults)} frames in 1 s`); // (2)
    const { offsetTop, cursor, security } = defaults.at(-1)!;
    lines.push(`last frame: offsetTop ${offsetTop}, cursor ${cursor}, security ${security}`);
    const [full] = await stream({ heartbeatIntervalMs: 0 });
    lines.push(`heartbeatIntervalMs 0: ${count(await stream({ heartbeatIntervalMs: 0 }))} frames`);
    const masked = await stream({ shouldEmitHeartbeat: () => false }); // (3)
    lines.push(`shouldEmitHeartbeat () => false: ${count(masked)} frames`);
    const [small] = await stream({ maxWidth: 400, maxHeight: 300, heartbeatIntervalMs: 0 });
    const smallerImage = small!.base64.length < full!.base64.length; // (4)
    lines.push(`maxWidth 400, maxHeight 300: smaller image ${smallerImage}, ` +
      `frame.width ${small!.width}`);
    const [low] = await stream({ quality: 10, heartbeatIntervalMs: 0 });
    const [high] = await stream({ quality: 90, heartbeatIntervalMs: 0 });
    const smaller = low!.base64.length < high!.base64.length;
    lines.push(`quality 10 frame smaller than quality 90: ${smaller}`);

    const heard = {
      onFocus: [] as string[], onFieldEdit: [] as string[], onBlur: [] as string[],
      onClick: [] as string[], onSubmit: [] as string[], onLoadingChange: [] as string[],
      onNavigation: [] as string[]
    };
    await browser.startScreencast({
      onFrame: () => {},
      handlers: { // (5)
        onFocus: (field) => heard.onFocus.push(field.name || "(no name)"),
        onFieldEdit: (name) => heard.onFieldEdit.push(name),
        onBlur: () => heard.onBlur.push("called"),
        onClick: (target) => heard.onClick.push(target),
        onSubmit: (names) => heard.onSubmit.push(names.join(", ")),
        onLoadingChange: (loading) => heard.onLoadingChange.push(String(loading)),
        onNavigation: (url) => heard.onNavigation.push(new URL(url).pathname)
      }
    });
    await browser.type({ label: "Note", text: "final" });
    await browser.click({ text: "Save" });
    await browser.type({ label: "Search", text: "shoes", pressEnter: true });
    await second();
    await browser.stopScreencast();
    for (const [handler, values] of Object.entries(heard)) {
      lines.push(`${handler}: ${[...new Set(values)].join("; ")}`);
    }

    await browser.open({ url: new URL("/feed", site).href });
    const frames: TakeoverScreencastFrame[] = [];
    const reported: string[] = [];
    await browser.startReporter({ // (6)
      onFrame: (frame) => frames.push(frame),
      handlers: {
        onScroll: () => reported.push("scroll"),
        onClick: (target) => reported.push(`click ${target}`)
      }
    });
    await browser.scroll({ direction: "down" });
    await browser.click({ text: "Post 3" });
    await second();
    await browser.stopReporter();
    lines.push(`startReporter: ${frames.length} frames, ` +
      `heard ${[...new Set(reported)].join("; ")}`);
    for (const line of lines) console.log(line);
    return { lines, small: small! };
  } finally {
    await browser.close();
  }
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
