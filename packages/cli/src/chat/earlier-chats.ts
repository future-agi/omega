/**
 * A chat from before Omega wrote down where each one ran names its model and nothing else. In a home where nothing speaks of a model
 * on an own computer or an own server, those chats ran at providers, so what memory has of them is there for every chat as before.
 * With one trace of such a model only a name says so that no other than the model's maker runs, and with an own server not even that:
 * a server can give its model any name. Looked at once, before the first turn, and kept: a list that a provider shortens later says
 * nothing about those chats, nor does an Ollama that is new. An own server that is set later does: it can have been there before.
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { isLocalServerVendor } from "../connect/local-server-probe.js";
import { catalogModelIdsForVendor } from "../connect/models-dev.js";
import { connectBaseHomeDir, connectStorePath } from "../connect/store.js";
import {
  CONNECT_VENDORS,
  DEFAULT_MODELS,
  VENDOR_PROFILES,
  vendorEnvApiKey,
  vendorForBackend,
} from "../connect/vendor-metadata.js";
import { isWithin, workedInBefore } from "../earlier-work.js";
import { ownField } from "../own-fields.js";
import { resolveMemoryStorePath } from "./agent-runtime.js";
import { readChatConfigScopes } from "./config.js";
import { directoryTrustRecordedBefore } from "./directory-trust.js";
import { loadCustomProviders } from "./custom-providers/with-overlay.js";
import { oldDefaultModel } from "./old-default-models.js";
import { MODELS_LISTED_EARLIER } from "./earlier-models.js";
import { type EarlierChats, saysProvider } from "./places-of-chats.js";
import { AT_A_PROVIDER, ON_THIS_COMPUTER } from "./places-of-words.js";
import { profileHome } from "./profiles.js";
import { resolveScheduledTaskStorePath } from "./scheduler-store.js";
import { defaultTrajectDbStorePath } from "./trajectdb-bridge.js";
import { readChatModelMemory } from "./unnamed-model.js";
import { gatewayAddress, placeOfModel } from "./words-of-chats.js";

const FILE = "earlier-chats.json";
const SAYS = ["providers", "names", "nothing"] as const satisfies readonly EarlierChats["say"][];

export interface EarlierChatsInput {
  readonly env: NodeJS.ProcessEnv;
  readonly workspaceRoot: string;
  /** The backend this chat starts with, when somebody named one. */
  readonly asked?: string | undefined;
  /** The file of the past turns of this chat. */
  readonly pastTurnsFile?: string | undefined;
  /** When this program began, in milliseconds. */
  readonly startedAt?: number;
}

/** What the home says about its chats without a place, and about work that was only planned in it. */
export function earlierChats(input: EarlierChatsInput): EarlierChats {
  const home = profileHome(input.env);
  const file = path.join(home, FILE);
  const { before, say } = keptOrSeen(input, home, file);
  // Past turns that lie elsewhere, as in a project, can be of another computer.
  const isOfThisHome = input.pastTurnsFile === undefined || isWithin(home, input.pastTurnsFile);
  return {
    before,
    say: isOfThisHome || say !== "providers" ? say : "names",
    knowsFolder: () =>
      workedInBefore(input.workspaceRoot, before, input.env) ||
      directoryTrustRecordedBefore({
        workspaceRoot: input.workspaceRoot,
        env: input.env,
        end: before,
      }),
  };
}

function keptOrSeen(input: EarlierChatsInput, home: string, file: string): EarlierChats {
  const known = kept(file);
  if (known !== undefined) {
    if (known.say === "nothing" || !knowsAnOwnServer(input.env)) return known;
    const stricter: EarlierChats = { ...known, say: "nothing" };
    const next = `${file}.${process.pid}.tmp`;
    try {
      writeFileSync(next, asKept(stricter), { mode: 0o600 });
      renameSync(next, file);
    } catch {
      // A home that cannot be written is asked again at the next start.
    }
    return stricter;
  }
  const turns = pastTurns(input);
  const seen: EarlierChats = {
    // From the start of this program on each turn has its place, and a trust that is given now says nothing about before.
    before: Math.floor(input.startedAt ?? performance.timeOrigin),
    say: turns === undefined ? "nothing" : whatIsSaid(input, turns),
  };
  // Kept where something is there that says no place. Without it another look finds nothing else, and a home stays as it was.
  const { env, workspaceRoot } = input;
  const isOfBefore =
    turns === undefined ||
    turns.some(({ ranAt }) => ranAt === undefined) ||
    [
      resolveMemoryStorePath([], workspaceRoot, env),
      resolveScheduledTaskStorePath(workspaceRoot),
    ].some((of) => existsSync(of));
  if (!isOfBefore) return seen;
  try {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    writeFileSync(file, asKept(seen), { flag: "wx", mode: 0o600 });
    return seen;
  } catch {
    return kept(file) ?? seen; // of two windows that start together the first counts
  }
}

const asKept = ({ before, say }: EarlierChats): string =>
  `${JSON.stringify({ version: 1, before, say })}\n`;

function kept(file: string): EarlierChats | undefined {
  try {
    const read: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (read === null || typeof read !== "object" || ownField(read, "version") !== 1)
      return undefined;
    const before = ownField(read, "before");
    const say = SAYS.find((one) => one === ownField(read, "say"));
    return typeof before === "number" && say !== undefined ? { before, say } : undefined;
  } catch {
    return undefined;
  }
}

interface Turn {
  readonly model: string;
  readonly ranAt?: string;
}

/** The files of past turns below `folder`, whatever they are called. */
const turnFilesIn = (folder: string): readonly string[] =>
  existsSync(folder)
    ? readdirSync(folder, { recursive: true, encoding: "utf8" })
        .filter((name) => name.endsWith(".jsonl"))
        .map((name) => path.join(folder, name))
    : [];

/** The past turns of everybody who chats in this home, also through a bot. Undefined when a file cannot be read. */
function pastTurns({ env, pastTurnsFile }: EarlierChatsInput): readonly Turn[] | undefined {
  const own = defaultTrajectDbStorePath(env);
  try {
    const others = [
      ...turnFilesIn(path.join(path.dirname(own), "users")),
      ...turnFilesIn(path.join(connectBaseHomeDir(env), "gateway")).filter(
        (file) => path.basename(file) === path.basename(own),
      ),
    ];
    return [...new Set([own, ...others, ...(pastTurnsFile === undefined ? [] : [pastTurnsFile])])]
      .filter((file) => existsSync(file))
      .flatMap((file) => readFileSync(file, "utf8").split("\n").flatMap(turnOf));
  } catch {
    return undefined;
  }
}

function turnOf(line: string): readonly Turn[] {
  if (line.trim() === "") return [];
  try {
    const turn: unknown = JSON.parse(line);
    if (turn === null || typeof turn !== "object") return [];
    const [model, ranAt] = [ownField(turn, "model"), ownField(turn, "ranAt")];
    return [
      {
        model: typeof model === "string" ? model.trim() : "",
        ...(typeof ranAt === "string" ? { ranAt } : {}),
      },
    ];
  } catch {
    return []; // a line that was cut off
  }
}

function whatIsSaid(input: EarlierChatsInput, turns: readonly Turn[]): EarlierChats["say"] {
  if (knowsAnOwnServer(input.env) || turns.some(({ ranAt }) => isOwn(ranAt))) return "nothing";
  const isAtGateway = placeOfModel("gateway", undefined, input.env) === AT_A_PROVIDER;
  const isOffered = modelsOfProviders(input);
  /** The demo is a model of nobody; the line chat writes no other name for a gateway than this. */
  const isNoOwn = (model: string): boolean =>
    model === "echo" || (model === "gateway" && isAtGateway) || isOffered(model);
  const ofNobody = turns.filter((turn) => turn.ranAt === undefined && !isNoOwn(turn.model));
  // Ollama writes `qwen3:4b`. Another name that no provider has is of a server that can have any name for its models.
  if (ofNobody.some(({ model }) => !model.includes(":"))) return "nothing";
  const ranHere = turns.some(({ model, ranAt }) => ranAt === ON_THIS_COMPUTER && model !== "echo");
  return hasLocalServer(input) || ranHere || ofNobody.length > 0 ? "names" : "providers";
}

const isOwn = (place: string | undefined): boolean =>
  place !== undefined && place !== AT_A_PROVIDER && place !== ON_THIS_COMPUTER;

/** Whether an address that is set or saved here leads to a server of the person's own. */
function knowsAnOwnServer(env: NodeJS.ProcessEnv): boolean {
  const saved = savedVendors(env);
  // The company's own GitHub is set for more than models: only a chat signed in there says that messages went to it.
  const vendors = Object.keys(VENDOR_PROFILES).filter(
    (vendor) => vendor !== "github-copilot" || saved.includes(vendor),
  );
  return (
    loadCustomProviders(env).some(({ id }) => placeOfModel(id, undefined, env) !== AT_A_PROVIDER) ||
    [...vendors, ...(gatewayAddress(env) === undefined ? [] : ["gateway"])].some((vendor) =>
      isOwn(placeOfModel(vendor, undefined, env)),
    )
  );
}

/** The providers that this start, the last chat and the settings of the person and the project name. */
function namedVendors({ env, workspaceRoot, asked }: EarlierChatsInput): readonly string[] {
  const { user, project } = readChatConfigScopes(workspaceRoot, env);
  const chosen = [user, project].flatMap(({ backend, model }) => [backend, model?.split("/")[0]]);
  return [asked, readChatModelMemory(env).lastVendor, ...chosen].map(
    (name) => name?.trim().toLowerCase() ?? "",
  );
}

/** Whether Ollama or LM Studio is here: set, chosen, saved, or in the person's folder. */
function hasLocalServer(input: EarlierChatsInput): boolean {
  const { env } = input;
  return (
    [env["OLLAMA_HOST"], env["OLLAMA_MODELS"]].some((value) => (value?.trim() ?? "") !== "") ||
    [...namedVendors(input), ...savedVendors(env)].some((name) => isLocalServerVendor(name)) ||
    personFolders(env).some((home) =>
      [".ollama", ".lmstudio", path.join(".cache", "lm-studio")].some((folder) =>
        existsSync(path.join(home, folder)),
      ),
    )
  );
}

/** The person's folder, and those of Windows when Omega runs in its Linux: the model servers are often outside. */
function personFolders(env: NodeJS.ProcessEnv): readonly string[] {
  const own = env["HOME"]?.trim() || env["USERPROFILE"]?.trim() || homedir();
  if ((env["WSL_DISTRO_NAME"]?.trim() ?? "") === "") return [own];
  try {
    return [own, ...readdirSync("/mnt/c/Users").map((name) => path.join("/mnt/c/Users", name))];
  } catch {
    return [own];
  }
}

/** The names of the providers in connect.json; never a key. */
function savedVendors(env: NodeJS.ProcessEnv): readonly string[] {
  try {
    const saved: unknown = JSON.parse(readFileSync(connectStorePath(env), "utf8"));
    const credentials =
      saved !== null && typeof saved === "object" ? ownField(saved, "credentials") : undefined;
    return credentials !== null && typeof credentials === "object" ? Object.keys(credentials) : [];
  } catch {
    return [];
  }
}

/**
 * Tells whether a provider that this home knows offers a model, or did in an earlier version. Another provider's list says nothing:
 * LM Studio and own servers call an open model exactly as those do that sell it.
 */
function modelsOfProviders(input: EarlierChatsInput): (model: string) => boolean {
  const { env } = input;
  const named = [...namedVendors(input), ...savedVendors(env)].map((name) =>
    vendorForBackend(name),
  );
  const vendors = CONNECT_VENDORS.filter(
    (vendor) =>
      !isLocalServerVendor(vendor) &&
      (named.includes(vendor) || vendorEnvApiKey(vendor, env) !== undefined),
  );
  const ids = vendors.flatMap((vendor) => [
    ...[DEFAULT_MODELS[vendor], ...catalogModelIdsForVendor(vendor)],
    ...(ownField(MODELS_LISTED_EARLIER, vendor) ?? []),
  ]);
  const offered = new Set(ids.map((id) => id.toLowerCase()));
  return (model) => {
    const name = model.toLowerCase();
    const vendor = vendors.find((one) => name.startsWith(`${one}/`) || name.startsWith(`${one}:`));
    return (
      saysProvider(model) ||
      offered.has(name) ||
      (vendor !== undefined && offered.has(name.slice(vendor.length + 1))) ||
      vendors.some((one) => oldDefaultModel(one, model) !== undefined)
    );
  };
}
