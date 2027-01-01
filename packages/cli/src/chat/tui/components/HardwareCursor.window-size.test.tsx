/** The window gets another size while nobody types: the cursor stands in the message box, not in the corner of the window. */
import { EventEmitter } from "node:events";
import { Terminal } from "@xterm/headless";
import { afterAll, afterEach, expect, it, vi } from "vitest";

/** In CI Ink draws no cursor. It looks once, when it is loaded. */
const saved = vi.hoisted(() => {
  const was = { CI: process.env.CI, CONTINUOUS_INTEGRATION: process.env.CONTINUOUS_INTEGRATION };
  process.env.CI = "false";
  process.env.CONTINUOUS_INTEGRATION = "false";
  return was;
});

import { Box, render, Text, type DOMElement } from "ink";
import { useRef } from "react";
import { HardwareCursor } from "./HardwareCursor.js";

afterAll(() => {
  for (const [key, value] of Object.entries(saved))
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
});

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

/** A page with a box in its last row but one. Another width draws the box anew, as the chat does where the names change their place. */
function Page({ columns, rows }: { readonly columns: number; readonly rows: number }) {
  const words = useRef<DOMElement | null>(null);
  return (
    <Box height={rows} width={columns} flexDirection="column">
      <HardwareCursor anchor={words} column={0} />
      <Box flexGrow={1} />
      <Box key={columns} ref={words} marginLeft={columns >= 100 ? 13 : 4}>
        <Text>Ask anything</Text>
      </Box>
      <Text>below</Text>
    </Box>
  );
}

it("goes with the message box to its place in the new window", async () => {
  const terminal = new Terminal({ cols: 120, rows: 30, allowProposedApi: true, convertEol: true });
  const stdout = Object.assign(new EventEmitter(), {
    isTTY: true,
    columns: 120,
    rows: 30,
    write: (chunk: string): boolean => {
      terminal.write(chunk);
      return true;
    },
  });
  const app = render(<Page columns={120} rows={30} />, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    exitOnCtrlC: false,
    patchConsole: false,
  });
  cleanups.push(() => {
    app.unmount();
    app.cleanup();
    terminal.dispose();
  });
  const place = () => [terminal.buffer.active.cursorX, terminal.buffer.active.cursorY];
  await vi.waitFor(() => expect(place()).toEqual([13, 28]));
  for (const [columns, rows] of [
    [80, 24],
    [130, 34],
  ] as const) {
    terminal.resize(columns, rows);
    Object.assign(stdout, { columns, rows });
    stdout.emit("resize");
    app.rerender(<Page columns={columns} rows={rows} />);
    await vi.waitFor(() =>
      expect(place(), `${columns} columns`).toEqual([columns >= 100 ? 13 : 4, rows - 2]),
    );
  }
});
