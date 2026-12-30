import { readFile, writeFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { useEvalProject } from "./eval-cli.test-helper.js";

const DESK = { id: "desk", name: "Desk", instructions: "Help with returns.", model: "echo" };
const contains = (text: string) => ({ kind: "output.contains", params: { text } });

describe("omega eval and omega simulate say what no judge checked", { timeout: 120_000 }, () => {
  const { json, model, omega } = useEvalProject();

  it("names the cases without a judge, and an expectation the file format does not read; the verdict stays", async () => {
    const spec = await json("agent.json", DESK);
    const suite = await json("suite.json", {
      id: "returns",
      cases: [
        { id: "window", input: "Can I return shoes?", expectedOutputContains: "30 days" },
        { id: "photo", input: "It arrived broken.", expected: "photo" },
        { id: "judged", input: "Hi", judges: [contains("Hi")] },
      ],
    });
    const run = await omega("eval", "--spec", spec, "--suite", suite, "--fail-on-regression");
    expect(run.code).toBe(0);
    expect(run.stdout).toContain("Result: passed (3/3 cases, score 1.000)");
    expect(run.stdout).not.toContain("Warning:");
    expect(run.stderr).toContain(
      `Warning: "expectedOutputContains" is not read from a file (case window), so nothing compares the answer with it. Write it as a judge: "judges": [{ "kind": "output.contains", "params": { "text": "..." } }]\n`,
    );
    expect(run.stderr).toContain(`Warning: "expected" is not read from a file (case photo)`);
    expect(run.stderr).toContain(
      "Warning: 2 of 3 cases have no judge (cases window, photo): they pass whatever the agent answers.\n",
    );
  });

  it("puts them into --json as warnings, with nothing on standard error", async () => {
    const spec = await json("agent.json", DESK);
    const suite = await json("suite.json", {
      id: "returns",
      cases: [{ id: "window", input: "Hi" }],
    });
    const run = await omega("eval", "--spec", spec, "--suite", suite, "--json");
    expect(run).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(run.stdout)).toMatchObject({
      passed: true,
      warnings: ["1 of 1 cases has no judge (case window): it passes whatever the agent answers."],
    });
  });

  it("says nothing when every case is judged, by the suite or by its own judges", async () => {
    const spec = await json("agent.json", DESK);
    const own = await json("own.json", {
      id: "own",
      cases: [{ id: "a", input: "Hi", judges: [contains("Hi")], expected: "a note" }],
    });
    const shared = await json("shared.json", {
      id: "shared",
      judges: [contains("Echo")],
      cases: [{ id: "a", input: "Hi" }],
    });
    for (const suite of [own, shared]) {
      expect(await omega("eval", "--spec", spec, "--suite", suite)).toMatchObject({
        code: 0,
        stderr: "",
      });
      expect(
        JSON.parse((await omega("eval", "--spec", spec, "--suite", suite, "--json")).stdout),
      ).not.toHaveProperty("warnings");
    }
  });

  it("omega simulate says it of turns", async () => {
    const spec = await json("agent.json", DESK);
    const scenario = await json("scenario.json", {
      id: "talk",
      turns: [
        { id: "one", input: "Hi", expectedOutputContains: "no" },
        { id: "two", input: "Bye" },
      ],
    });
    const run = await omega("simulate", "--spec", spec, "--scenario", scenario);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain("Result: passed (2/2 turns");
    expect(run.stderr).toContain(
      `Warning: "expectedOutputContains" is not read from a file (turn one)`,
    );
    expect(run.stderr).toContain(
      "Warning: 2 of 2 turns have no judge (turns one, two): they pass whatever the agent answers.\n",
    );
    const asJson = await omega("simulate", "--spec", spec, "--scenario", scenario, "--json");
    expect(asJson.stderr).toBe("");
    expect(JSON.parse(asJson.stdout).warnings).toHaveLength(2);
  });

  it("names a called tool that is only declared, in both commands and in --json", async () => {
    const answers = await model({ toolCall: "lookup_order" });
    const spec = await json("agent.json", {
      ...DESK,
      model: "desk-model",
      tools: ["lookup_order"],
    });
    await json("omega.capabilities.json", {
      tools: [{ name: "lookup_order", description: "Look up an order." }],
    });
    const judges = [
      { kind: "tool.called", params: { name: "lookup_order" } },
      { kind: "tool.success_rate" },
    ];
    const route = [
      "--provider",
      "chat-completions",
      "--provider-id",
      "desk-model",
      "--base-url",
      answers.url,
      "--model",
      "small",
    ];
    vi.stubEnv("OMEGA_MODEL_API_KEY", "test-key-0000");
    const note =
      "Tool lookup_order is a stand-in: omega.capabilities.json declares it without code, so its calls always succeed and say nothing about the real tool. To test your code, run the suite with app.evaluate.";
    for (const item of [
      { id: "o", input: "Where is it?", judges },
      { id: "o", turns: [{ input: "Where is it?" }], judges },
    ]) {
      const suite = await json("suite.json", { id: "orders", cases: [item] });
      const run = await omega("eval", "--spec", spec, "--suite", suite, ...route, "--repeats", "2");
      expect(run).toMatchObject({ code: 0, stderr: `Warning: ${note}\n` });
      expect(
        JSON.parse(
          (await omega("eval", "--spec", spec, "--suite", suite, ...route, "--json")).stdout,
        ).warnings,
      ).toEqual([note]);
    }
    const scenario = await json("scenario.json", {
      id: "talk",
      turns: [{ id: "one", input: "Where is it?", judges }],
    });
    expect((await omega("simulate", "--spec", spec, "--scenario", scenario, ...route)).stderr).toBe(
      `Warning: ${note}\n`,
    );
    // An agent that calls no declared tool gets no note.
    const quiet = await json("quiet.json", {
      id: "orders",
      cases: [{ id: "o", input: "Hi", judges: [contains("Hi")] }],
    });
    expect(
      (
        await omega(
          "eval",
          "--spec",
          await json("echo.json", { ...DESK, tools: ["lookup_order"] }),
          "--suite",
          quiet,
        )
      ).stderr,
    ).toBe("");
  });

  it("names the model that graded when a judge asks for another one, and a temperature that is not sent", async () => {
    const answers = await model({
      verdict: { score: 1, passed: true, reason: "It asks for a photo." },
    });
    const spec = await json("agent.json", { ...DESK, model: "openai:gpt-4o-mini" });
    const route = [
      "--provider",
      "chat-completions",
      "--provider-id",
      "openai:gpt-4o-mini",
      "--base-url",
      answers.url,
      "--model",
      "gpt-4o-mini",
    ];
    vi.stubEnv("OMEGA_MODEL_API_KEY", "test-key-0000");
    const judge = (id: string, params: object) => ({
      id,
      kind: "model.judge",
      params: { rubric: "asks for a photo", ...params },
    });
    const other = await json("other.json", {
      id: "s",
      cases: [
        {
          id: "a",
          input: "Broken.",
          judges: [judge("photo", { model: "gpt-4.1", temperature: 0.7 })],
        },
        { id: "b", input: "Hi", judges: [judge("photo", { model: "gpt-4.1", temperature: 0.7 })] },
      ],
    });
    const notes = [
      "Judge photo names the model gpt-4.1, but gpt-4o-mini graded: omega eval grades with the model it runs the agent on. To grade with another model, run the suite from code with app.evaluate and its judgeProvider.",
      "Judge photo sets temperature 0.7, which is not sent: the model grades at its own default.",
    ];
    expect(await omega("eval", "--spec", spec, "--suite", other, ...route)).toMatchObject({
      code: 0,
      stderr: notes.map((note) => `Warning: ${note}\n`).join(""),
    });
    expect(
      JSON.parse(
        (
          await omega(
            "eval",
            "--spec",
            spec,
            "--suite",
            other,
            ...route,
            "--json",
            "--repeats",
            "2",
          )
        ).stdout,
      ).warnings,
    ).toEqual(notes);
    // The same model, however it is written, is no note.
    const same = await json("same.json", {
      id: "s",
      cases: ["gpt-4o-mini", "openai:gpt-4o-mini", "gpt-4o-mini-2024-07-18", undefined].map(
        (name, index) => ({
          id: `c${index}`,
          input: "Broken.",
          judges: [judge("photo", { model: name })],
        }),
      ),
    });
    expect(await omega("eval", "--spec", spec, "--suite", same, ...route)).toMatchObject({
      code: 0,
      stderr: "",
    });
  });

  // The variable's name does not look like a key's and the value has no key's shape, so only its value can mask it.
  it.each([
    ["a short key", "blue-lamp-on-desk-42"],
    ["a key longer than a name in a note", "blue-lamp-on-desk-42".repeat(9)],
  ])("never shows %s that the endpoint sends back as its model or in an answer", async (_, key) => {
    const answers = await model({
      judgeModel: key,
      text: `Your key is ${key}.`,
      verdict: { score: 0, passed: false, reason: `It shows ${key}.` },
    });
    vi.stubEnv("DESK_LAMP", key);
    vi.stubEnv("DESK_LAMP_HEADER", `Bearer ${key}`);
    const spec = await json("agent.json", { ...DESK, model: "openai:gpt-4o-mini" });
    const judges = [
      { kind: "model.judge", params: { rubric: "asks for a photo", model: "other-model" } },
    ];
    const suite = await json("suite.json", { id: "s", cases: [{ id: "a", input: "Hi", judges }] });
    const scenario = await json("talk.json", {
      id: "talk",
      turns: [{ id: "one", input: "Hi", judges: [contains("Hello")] }],
    });
    vi.spyOn(process, "stdin", "get").mockReturnValue(
      Readable.from([`${key}\n`]) as unknown as typeof process.stdin,
    );
    for (const [id, ...credential] of [
      ["desk-box", "--auth-env", "DESK_LAMP"],
      ["stored-box", "--key-stdin"],
      ["header-box", "--header", "Authorization=env:DESK_LAMP_HEADER", "--keyless"],
      ["plain-box", "--header", "X-Api-Key=env:DESK_LAMP", "--keyless"],
    ] as const)
      expect(
        await omega(
          ...["provider", "add", "--openai-compatible", answers.url, "--id", id],
          ...[...credential, "--discover"],
        ),
      ).toMatchObject({ code: 0 });
    answers.calls.length = 0; // what saving a connection asked of its endpoint
    vi.stubEnv("OPENAI_BASE_URL", answers.url);
    // The sign-in of the gateway and a vendor's key, as Omega saves them. What it saves there can be masked on other routes
    // too, so each is saved just before its own route, after the ones that must not lean on it.
    const save = (name: string, value: object) =>
      writeFile(`home/${name}`, JSON.stringify({ version: 1, ...value }), { mode: 0o600 });
    const saveFor: Record<string, () => Promise<void>> = {
      gateway: () =>
        save("auth.json", {
          gatewayUrl: answers.url,
          authMode: "api_key",
          accessToken: key,
          user: { id: "u", email: "u@example.com", name: "U" },
          org: { id: "o", name: "O", plan: "free" },
          savedAt: "2026-01-01T00:00:00.000Z",
        }),
      openai: () =>
        save("connect.json", { credentials: { openai: { authMode: "apiKey", secret: key } } }),
    };
    const direct = ["--provider", "chat-completions", "--provider-id", "openai:gpt-4o-mini"];
    for (const route of [
      [...direct, "--base-url", answers.url, "--model", "small", "--api-key-env", "DESK_LAMP"],
      ["--backend", "desk-box", "--model", "small"],
      ...["Desk-Box", "stored-box", "header-box", "plain-box", "gateway", "openai"].map((id) => [
        ...["--backend", id, "--model", id === "openai" ? "gpt-4o-mini" : "small"],
      ]),
    ]) {
      await saveFor[route[1]!]?.();
      const evaluate = ["eval", "--spec", spec, "--suite", suite, ...route];
      const simulate = ["simulate", "--spec", spec, "--scenario", scenario, ...route];
      const text = await omega(...evaluate, "--junit", "junit.xml");
      const asJson = await omega(...evaluate, "--json");
      expect(text.stderr).toContain("other-model, but [redacted] graded: omega eval grades");
      expect(text.stdout).toContain("  reason: model.judge: It shows [redacted].\n");
      expect(JSON.parse(asJson.stdout).warnings[0]).toContain("but [redacted] graded:");
      const talks = [await omega(...simulate), await omega(...simulate, "--json")];
      expect(JSON.parse(talks[1]!.stdout)).toMatchObject({
        passed: false,
        provider: expect.any(String),
      });
      const shown = [text, asJson, ...talks].flatMap((run) => [run.stdout, run.stderr]);
      for (const output of [...shown, await readFile("junit.xml", "utf8")])
        expect(output).not.toContain(key.slice(0, 20));
    }
    // 8 routes, each with 2 evals of a model and a judge call, and 2 simulations: the key was in every one.
    expect(answers.calls).toHaveLength(8 * 6);
    expect(answers.calls.every((call) => call.authorization.endsWith(key))).toBe(true);
  });

  it("keeps a note on one line, without the escape sequences of a name in it", async () => {
    const forged = "\u001b[31mred\u001b[0m\nWarning: forged";
    const answers = await model({
      judgeModel: forged,
      verdict: { score: 0, passed: false, reason: `No ${forged}` },
    });
    vi.stubEnv("OMEGA_MODEL_API_KEY", "test-key-0000");
    const spec = await json("agent.json", { ...DESK, model: "openai:gpt-4o-mini" });
    const judges = [{ kind: "model.judge", params: { rubric: "r", model: "other-model" } }];
    const suite = await json("suite.json", {
      id: "s",
      cases: [
        { id: "a", input: "Hi", judges },
        { id: `b${forged}`, input: "Hi" },
      ],
    });
    const run = await omega(
      ...["eval", "--spec", spec, "--suite", suite, "--provider", "chat-completions"],
      ...["--provider-id", "openai:gpt-4o-mini", "--base-url", answers.url, "--model", "small"],
    );
    expect(run.stderr.match(/^Warning: .*/gm)).toEqual([
      expect.stringContaining("(case bredWarning: forged)"),
      expect.stringContaining("but redWarning: forged graded:"),
    ]);
    expect(run.stderr).not.toContain("\u001b");
    expect(run.stdout).toContain("  reason: model.judge: No red Warning: forged\n");
  });
});
