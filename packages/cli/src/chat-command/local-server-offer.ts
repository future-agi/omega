import {
  lineModeTrustAnswerReader,
  lineModeTrustCardAsks,
} from "../chat/line-answer.js";
import { printableName } from "../chat/directory-trust-preview.js";
import type { ChatCommandIo } from "../chat/types.js";
import { unnamedRoutePermitted } from "../chat/unnamed-model.js";
import { writeOut } from "../chat/utils.js";
import {
  chooseLocalServerModel,
  localServerLabel,
  probeLocalServer,
  type LocalServerProbeResult,
  type LocalServerVendor,
} from "../connect/local-server-probe.js";
import { VENDOR_PROFILES } from "../connect/vendor-metadata.js";
import { localOnlyRemoteRefusal } from "../local-only-guard.js";

/** What to say under "No model is connected" when a model server runs on this computer. */
export interface LocalServerOffer {
  /** Names the server, its model and the command; for a server without a model, what to download first. */
  readonly line: string;
  /** Set when the server has a model: the backend and model a person at the terminal is asked about. */
  readonly answer?: {
    readonly backend: LocalServerVendor;
    readonly name: string;
    readonly model: string;
  };
}

/** Ask Ollama and LM Studio, once and for at most a second, whether they could answer a launch that found no model. */
export async function runningLocalServerOffer(
  io: ChatCommandIo,
  json: boolean,
): Promise<LocalServerOffer | undefined> {
  const options = {
    env: io.env ?? process.env,
    ...(io.fetch !== undefined ? { fetch: io.fetch } : {}),
  };
  // Nobody named the server, so one that the company's rules do not permit is not named here either.
  const permitted = ({ vendor }: LocalServerProbeResult, defaultModel?: string): boolean =>
    unnamedRoutePermitted(
      { id: vendor, keyless: true, ...(defaultModel !== undefined ? { defaultModel } : {}) },
      options.env,
    );
  const localVendors = (["ollama", "lmstudio"] as const).filter(
    (vendor) => localOnlyRemoteRefusal({ env: options.env, provider: vendor }) === undefined,
  );
  const listed = (
    await Promise.all(localVendors.map((vendor) => probeLocalServer(vendor, options)))
  ).filter((probe) => probe.listed && permitted(probe));
  const probe = listed.find((candidate) => candidate.models.length > 0) ?? listed[0];
  if (probe === undefined) return undefined;
  const name = localServerLabel(probe.vendor).replace(/ \(local\)$/u, "");
  const command = `omega chat --backend ${probe.vendor}${json ? " --json" : ""} "your question"`;
  // The chat runs the model its variable names, such as OMEGA_OLLAMA_MODEL: the offer is about that one.
  const { modelEnv } = VENDOR_PROFILES[probe.vendor];
  const named = options.env[modelEnv]?.trim() || undefined;
  const choice = chooseLocalServerModel(
    probe,
    named,
    `run \`${command}\``,
    `set ${modelEnv} to one of those`,
  );
  if (!choice.ok) return { line: choice.reason };
  if (!permitted(probe, choice.model)) return undefined;
  const model = printableName(choice.model);
  return {
    line: `${name} is running with ${model}. To use it: ${command}`,
    answer: { backend: probe.vendor, name, model },
  };
}

/**
 * Whether the person at the terminal wants this one message sent to the running server. Only an explicit yes counts:
 * Enter, the end of the input and Ctrl-C leave the launch refused, as it is for a script, which is never asked.
 */
export async function personAcceptsLocalServer(
  io: ChatCommandIo,
  json: boolean,
  offer: LocalServerOffer,
): Promise<boolean> {
  // Where the trust question is asked: a person at a terminal, not --json and not CI. The `stdin` of a one-turn launch
  // is its one message, not the terminal's input, so it does not say whether a person is there.
  const { stdin: _message, oneShot: _oneShot, ...terminal } = io;
  const asks = lineModeTrustCardAsks(terminal, { json, oneShot: false });
  if (offer.answer === undefined || !asks) return false;
  await dropTypedAhead();
  const answer = await lineModeTrustAnswerReader(io, (text) => writeOut(io, text))(
    `Send this message to ${offer.answer.name} (${offer.answer.model}) now? [y/N] `,
  );
  return /^y(?:es)?$/iu.test(answer?.trim() ?? "");
}

/** Reads away what was typed before the question was on the screen: it answers something else. */
async function dropTypedAhead(): Promise<void> {
  const { stdin } = process;
  if (stdin.isTTY !== true) return;
  const drop = (): void => undefined;
  stdin.setRawMode(true); // also hands over a line that is not finished
  stdin.on("data", drop);
  await new Promise((resolve) => setTimeout(resolve, 50));
  stdin.off("data", drop);
  stdin.pause();
  stdin.setRawMode(false);
}
