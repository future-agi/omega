import { expect, it } from "vitest";
import { runGatewayCommand } from "./gateway-command.js";

it("omega gateway service is a command of its own, and omega gateway --help names it", async () => {
  const run = async (args: readonly string[]) => {
    let text = "";
    const write = (value: string): boolean => {
      text += value;
      return true;
    };
    const code = await runGatewayCommand(args, { env: {}, stdout: { write } });
    return { code, text };
  };
  expect(await run(["service", "--help"])).toEqual({
    code: 0,
    text: expect.stringContaining("omega gateway service install [--activate]"),
  });
  expect((await run(["service", "begin"])).code).toBe(2);
  expect((await run(["--help"])).text).toContain(
    "omega gateway service <install|status|uninstall>",
  );
});
