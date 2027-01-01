/**
 * What each member of a society run did, read from the calls to its model: its answer, the model, the tokens, and the
 * tools it had with how often it called each. One reading for every route, so the report of `omega society run` says the
 * same of a member whether it is text only or works with tools in a runtime of its own.
 */
import {
  keepInternalCallsOnGenerate,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  redactSecretValuesInText,
} from "@omega/core";
import { AsyncScope } from "../async-scope.js";
import { maskForDisplay } from "../display-cut.js";
import type { ElasticMemberRunner } from "./elastic-turn.js";
import { attributeSocietyCall } from "./society-usage-ledger.js";
import type { FixedSocietyMemberRunner } from "./tool-member-runner.js";

/** One tool that a member had. */
export interface SocietyMemberTool {
  readonly name: string;
  /** How often its model called it. 0: it had the tool and did not use it. */
  readonly calls: number;
}

/** What the report says of a member's work. `null`: its model was never asked, so nothing is known. */
export interface SocietyMemberWork {
  /** Its latest answer, whole, with secrets masked. */
  readonly output: string | null;
  readonly model: string | null;
  readonly tokens: { readonly inputTokens: number; readonly outputTokens: number };
  /** The tools it had. Empty: it had none. */
  readonly tools: readonly SocietyMemberTool[] | null;
}

interface Work {
  output: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  readonly tools: Map<string, number>;
}

export interface SocietyMemberWorkRecorder {
  /** Reads each call that `inner` gets. */
  provider(inner: ModelProvider): ModelProvider;
  /** Members that work in a runtime of their own: their calls do not name them. */
  elasticRunner(runner: ElasticMemberRunner): ElasticMemberRunner;
  fixedRunner(runner: FixedSocietyMemberRunner): FixedSocietyMemberRunner;
  of(memberId: string): SocietyMemberWork;
}

function textOf({ content }: ModelResponse): string {
  if (typeof content === "string") return content.trim();
  return content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("")
    .trim();
}

/** The text without the secrets that this process knows, and without what looks like a key. */
export const withoutSecrets = (text: string): string =>
  redactSecretValuesInText(maskForDisplay(text));

/** `modelId`: the model of a provider that names none itself. */
export function createSocietyMemberWorkRecorder(modelId: string): SocietyMemberWorkRecorder {
  const members = new Map<string, Work>();
  const atWork = new AsyncScope<string>();
  /** Whose call it is, and whether its answer is the member's own work and not a reply to another member. */
  const callerOf = (request: ModelRequest) => {
    // The name on the call comes first: a member that asks another one does so from its own runtime.
    const { participant, role } = attributeSocietyCall(request);
    if (role === "member" || role === "peer")
      return { id: participant, isOwnWork: role === "member" };
    const id = atWork.getStore();
    return id === undefined ? undefined : { id, isOwnWork: true };
  };
  return {
    provider(inner) {
      const begins = (request: ModelRequest): void => {
        const caller = callerOf(request);
        if (caller === undefined) return;
        const model = inner.route?.modelId ?? modelId;
        const work = members.get(caller.id);
        if (work === undefined)
          members.set(caller.id, {
            output: "",
            model,
            inputTokens: 0,
            outputTokens: 0,
            tools: new Map((request.tools ?? []).map(({ name }) => [name, 0])),
          });
        else {
          work.model = model;
          for (const { name } of request.tools ?? [])
            if (!work.tools.has(name)) work.tools.set(name, 0);
        }
      };
      const ends = (request: ModelRequest, response: ModelResponse | undefined): void => {
        const caller = callerOf(request);
        const work = caller === undefined ? undefined : members.get(caller.id);
        if (caller === undefined || work === undefined || response === undefined) return;
        work.inputTokens += response.usage?.inputTokens ?? 0;
        work.outputTokens += response.usage?.outputTokens ?? 0;
        for (const { name } of response.toolCalls ?? [])
          work.tools.set(name, (work.tools.get(name) ?? 0) + 1);
        const text = caller.isOwnWork ? textOf(response) : "";
        if (text !== "") work.output = text;
      };
      const generate: ModelProvider["generate"] = async (request) => {
        begins(request);
        const response = await inner.generate(request);
        ends(request, response);
        return response;
      };
      const stream: NonNullable<ModelProvider["stream"]> = async function* (request) {
        begins(request);
        for await (const event of inner.stream!(request)) {
          if (event.kind === "model.stream.completed") ends(request, event.response);
          yield event;
        }
      };
      // It only looks on: all else of the provider stays as it is, and the runners count the run's usage above it.
      return keepInternalCallsOnGenerate(
        inner,
        new Proxy(inner, {
          get(target, name) {
            if (name === "generate") return generate;
            const value: unknown = Reflect.get(target, name, target);
            if (name === "stream") return value === undefined ? undefined : stream;
            return typeof value === "function" ? value.bind(target) : value;
          },
        }),
      );
    },
    elasticRunner: (runner) => async (input) =>
      input.memberId === undefined
        ? await runner(input)
        : await atWork.run(input.memberId, runner, input),
    fixedRunner: (runner) => async (input) => await atWork.run(input.assignee, runner, input),
    of(memberId) {
      const work = members.get(memberId);
      if (work === undefined)
        return {
          output: null,
          model: null,
          tokens: { inputTokens: 0, outputTokens: 0 },
          tools: null,
        };
      return {
        output: work.output === "" ? null : withoutSecrets(work.output),
        model: work.model,
        tokens: { inputTokens: work.inputTokens, outputTokens: work.outputTokens },
        tools: [...work.tools].map(([name, calls]) => ({ name, calls })),
      };
    },
  };
}
