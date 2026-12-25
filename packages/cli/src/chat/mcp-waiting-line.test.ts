import { afterEach, expect, it, vi } from "vitest";

import { createChatActivityIndicator } from "./activity-indicator.js";
import { loadChatMcpTools } from "./mcp-bridge.js";
import { waitingServersHint } from "./mcp-waiting-line.js";

afterEach(() => {
  vi.useRealTimers();
});

it("names the servers that have not answered yet, and drops each one that answers or fails", async () => {
  const answer = new Map<string, () => void>();
  const told: (readonly string[])[] = [];
  const loading = loadChatMcpTools(
    [
      { name: "docs", command: "x" },
      { name: "off", command: "x", enabled: false },
      { name: "broken", command: "x" },
      { name: "slow", command: "x" },
    ],
    {
      env: {},
      mcpClientFactory: ({ name }) => ({
        listTools: () =>
          new Promise((resolve, reject) => {
            answer.set(name, name === "broken" ? () => reject(new Error("no")) : () => resolve([]));
          }),
        callTool: async () => ({ content: [] }),
      }),
    },
    { onWaiting: (names) => told.push(names) },
  );
  await vi.waitFor(() => expect(answer.size).toBe(3));
  expect(told).toEqual([["docs", "broken", "slow"]]);
  for (const [name, left] of [
    ["docs", ["broken", "slow"]],
    ["broken", ["slow"]],
    ["slow", []],
  ] as const) {
    answer.get(name)!();
    await vi.waitFor(() => expect(told.at(-1)).toEqual(left));
  }
  await loading;
});

it("reports nothing more once the wait has ended, also when a server answers later", async () => {
  let answer!: () => void;
  const told: (readonly string[])[] = [];
  await loadChatMcpTools(
    [{ name: "late", command: "x" }],
    {
      env: {},
      mcpClientFactory: () => ({
        listTools: () =>
          new Promise((resolve) => {
            answer = () => resolve([]);
          }),
        callTool: async () => ({ content: [] }),
      }),
    },
    { waitMs: 20, onWaiting: (names) => told.push(names) },
  );
  expect(told).toEqual([["late"], []]);
  answer();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(told).toEqual([["late"], []]);
});

it("prints names as plain text and cuts long ones", () => {
  expect(waitingServersHint([])).toBeUndefined();
  expect(waitingServersHint(["docs"])).toBe("waiting for MCP server docs");
  expect(waitingServersHint(["docs", "search"])).toBe("waiting for MCP servers docs and search");
  expect(waitingServersHint(["a", "b", "c", "d"])).toBe("waiting for MCP servers a, b and 2 more");
  expect(waitingServersHint(["\u001b[31mred\u001b[0m\u0007\r\n\u202ename\u001b[2J"])).toBe(
    "waiting for MCP server redname",
  );
  expect(waitingServersHint(["n".repeat(90)])).toMatch(/^waiting for MCP server n{39,40}…$/u);
});

it("changes the words of a running line without starting its time again", () => {
  vi.useFakeTimers();
  let text = "";
  const line = createChatActivityIndicator({
    io: { stdout: Object.assign({ write: (chunk: string) => ((text += chunk), true) }) as never },
    enabled: true,
    label: "loading chat tools",
    hint: "all",
  });
  line.start();
  vi.advanceTimersByTime(12_000);
  text = "";
  line.setHint("waiting for MCP server docs");
  expect(text).toContain("loading chat tools 12s | waiting for MCP server docs");
  line.stop();
  text = "";
  line.setHint("later");
  expect(text).toBe("");
});
