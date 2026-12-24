import { afterEach, describe, expect, it } from "vitest";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";
import { defaultTuiTheme } from "../theme.js";
import type { TuiModelOption } from "../types.js";
import { OrderedModelPicker, providersInUseFirst } from "./OrderedModelPicker.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

const option = (
  vendor: string,
  configured: boolean,
  rest: Partial<TuiModelOption> = {},
): TuiModelOption => ({
  vendor,
  label: vendor,
  defaultModel: `${vendor}-model`,
  configured,
  via: configured ? "connect" : "none",
  ...rest,
});
const OPTIONS: readonly TuiModelOption[] = [
  option("anthropic", false),
  option("openai", true),
  option("ollama", false, { via: "local" }),
  option("shared", true, { waiting: true }),
  option("my-server", true),
  option("echo", true),
];
const vendors = (options: readonly TuiModelOption[]): readonly string[] =>
  options.map((o) => o.vendor);
/** The provider rows on screen, top to bottom. */
const rows = (frame: string): readonly string[] =>
  [...frame.matchAll(/[●○] \d+\. (\S+)/gu)].map((match) => match[1]!);

describe("the provider order of /model", () => {
  it("lists the one in use first, then the connected ones, then the rest as before", () => {
    expect(vendors(providersInUseFirst(OPTIONS, "my-server"))).toEqual([
      "my-server",
      "openai",
      "anthropic",
      "ollama",
      "shared",
      "echo",
    ]);
  });

  it("with no model in use, starts with the connected ones and keeps the offline echo last", () => {
    expect(vendors(providersInUseFirst(OPTIONS, ""))).toEqual([
      "openai",
      "my-server",
      "anthropic",
      "ollama",
      "shared",
      "echo",
    ]);
  });

  it("keeps every row in its place while the list is open, also when a local server answers", () => {
    const at = (options: readonly TuiModelOption[]) => (
      <OrderedModelPicker
        theme={defaultTuiTheme}
        options={options}
        currentVendor="my-server"
        onSelect={() => {}}
      />
    );
    const { lastFrame, rerender } = render(at(OPTIONS));
    const opened = rows(lastFrame() ?? "");
    expect(opened.slice(0, 2)).toEqual(["my-server", "openai"]);
    rerender(
      at(
        OPTIONS.map((o) =>
          o.vendor === "ollama"
            ? { ...o, configured: true, serverStatus: "running · 2 models" }
            : o,
        ),
      ),
    );
    expect(lastFrame() ?? "").toContain("running · 2 models");
    expect(rows(lastFrame() ?? "")).toEqual(opened);
  });
});
