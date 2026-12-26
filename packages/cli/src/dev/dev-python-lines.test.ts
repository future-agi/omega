// Which Python the project's agents run in, said once for each at the start of `omega dev`.
import { describe, expect, it } from "vitest";
import { pythonLines } from "./dev-human-print.js";

const python = (path?: string) => ({
  runtime: { language: "python", version: "3.12.3", ...(path === undefined ? {} : { path }) },
});

describe("pythonLines", () => {
  it("names each Python once, and nothing for other languages or an older bridge", () => {
    expect(
      pythonLines(
        [python(".venv/bin/python"), python(".venv/bin/python"), python("~/agents/bin/python3")],
        "/work/shop",
        {},
      ),
    ).toEqual(["Python: .venv/bin/python (3.12.3)", "Python: ~/agents/bin/python3 (3.12.3)"]);
    expect(
      pythonLines(
        [python(), { runtime: { language: "node", version: "22.1.0", path: "/usr/bin/node" } }, {}],
        "/work/shop",
        {},
      ),
    ).toEqual([]);
  });

  it("says that an active environment is not used when the project's own .venv goes before it", () => {
    const env = { VIRTUAL_ENV: "/home/someone/envs/shop" };
    expect(pythonLines([python(".venv/bin/python")], "/work/shop", env)).toEqual([
      "Python: .venv/bin/python (3.12.3). The active environment /home/someone/envs/shop is not used, because this folder has a .venv",
    ]);
    expect(
      pythonLines([python(".venv/bin/python")], "/work/shop", { VIRTUAL_ENV: "/work/shop/.venv" }),
    ).toEqual(["Python: .venv/bin/python (3.12.3)"]);
    expect(pythonLines([python("~/envs/shop/bin/python")], "/work/shop", env)).toEqual([
      "Python: ~/envs/shop/bin/python (3.12.3)",
    ]);
  });
});
