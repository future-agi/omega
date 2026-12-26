/**
 * What was said in a chat on a model of the person's own computer goes to no other provider by itself. Whatever a turn leaves for
 * later chats is marked with the place its model was at: records in memory, past turns, what teams learned, helpers, planned
 * messages. A request to a provider is given nothing that is marked with another place. What the person had saved on purpose goes
 * along with every chat. Who goes on with a chat on another model by /model takes along what stands in it: its messages, and what its
 * helpers and task trees found. Memory adds nothing from here to them, and no chat is known by its id: after /new the window has the
 * id of the old chat for a moment more.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import {
  isHostedOllamaBaseUrl,
  type MemoryRecord,
  type ModelProvider,
  type OmegaApp,
  resolveOneKeyGateway,
} from "@omega/core";
import type { SocietyBrain } from "../society/brain.js";
import { isLoopbackHost } from "../connect/model-registry-overlay.js";
import { isLocalServerVendor } from "../connect/local-server-probe.js";
import { ownServerHost } from "../connect/own-server-host.js";
import { providerCredential } from "../connect/provider-credential.js";
import { vendorAtAddress, vendorForBackend } from "../connect/vendor-metadata.js";
import { loadGatewayAuth } from "../gateway-auth-store.js";
import { ownField } from "../own-fields.js";
import { loadCustomProviders } from "./custom-providers/with-overlay.js";
import { chatProviderCatalogEntryForBackend } from "./provider-catalog.js";
import { isPlaybook } from "../playbooks-of-users.js";
import type { ChatBackgroundTask } from "./background-tasks.js";
import { isLearnedConvention, isUserFactRecord } from "./memory-operator.js";
import {
  type EarlierChats,
  placeOfTurn,
  placesOfChats,
  type TurnWithPlace,
} from "./places-of-chats.js";
import { AT_A_PROVIDER, isForThePerson, ON_THIS_COMPUTER, RAN_AT } from "./places-of-words.js";
import type { TrajectDbBridge } from "./trajectdb-bridge.js";

/** Ollama's own tag for a model that it passes on to its cloud, such as `gpt-oss:120b-cloud`. */
const PASSED_ON = /:(?:[a-z0-9._-]*-)?cloud$/iu;

/**
 * Where the messages of a chat go: to the provider that is `running`; before there is one, by the name that was `asked` for. A
 * provider only where that is sure: by its name with no address in its place, or by an
 * address that is known as a provider's own. Every other address is a place of its own, by its host, and so is a name nobody knows: a
 * server in the office, a proxy with a public name, another computer.
 */
export function placeOfModel(
  asked: string | undefined,
  model: string | undefined,
  env: NodeJS.ProcessEnv,
  running?: ModelProvider,
): string {
  const credential = providerCredential(running);
  const vendor = running?.route?.providerId ?? credential?.vendor ?? asked;
  const name = vendor?.trim().toLowerCase() ?? "";
  // A model named as `mistral/<model>` leaves the asked name at "echo": only the demo itself is here.
  if (name === "echo") return (running?.id ?? "echo") === "echo" ? ON_THIS_COMPUTER : "own:unknown";
  if (name === "gateway") return placeOfAddress(gatewayAddress(env));
  // Such as OPENAI_BASE_URL: the name says a provider, the messages go to that address. Those of a sign-in do not.
  const instead = ownServerHost(name, credential?.authMode === "oauth", env, credential?.meta);
  if (isLocalServerVendor(name)) {
    if (PASSED_ON.test(model?.trim() ?? "")) return "own:ollama.com";
    if (instead === undefined || isOnThisComputer(instead)) return ON_THIS_COMPUTER;
    return isHostedOllamaBaseUrl(`https://${instead}`) ? AT_A_PROVIDER : `own:${instead}`;
  }
  if (instead !== undefined) return placeOfAddress(`https://${instead}`);
  const own = loadCustomProviders(env).find(({ id }) => id.toLowerCase() === name);
  if (own !== undefined) {
    // A server that asks for a key can be one that passes the messages on, also on this computer.
    const isPlain =
      own.keyless === true || (own.apiKeyEnv === "" && own.credentialRef === undefined);
    const host = hostOf(own.baseUrl);
    return isPlain && host !== undefined && isOnThisComputer(host)
      ? ON_THIS_COMPUTER
      : placeOfAddress(own.baseUrl);
  }
  const isKnown =
    vendorForBackend(name) !== undefined || chatProviderCatalogEntryForBackend(name) !== undefined;
  return isKnown ? AT_A_PROVIDER : `own:${name === "" ? "unknown" : name}`;
}

const isOnThisComputer = (host: string): boolean =>
  URL.canParse(`http://${host}`) && isLoopbackHost(new URL(`http://${host}`).hostname);

/** Where the gateway backend sends to: what the variable says, else the saved login, else the one key (backend-resolution.ts). */
export function gatewayAddress(env: NodeJS.ProcessEnv): string | undefined {
  const named = env["OMEGA_MODEL_BASE_URL"]?.trim();
  if (named !== undefined && named !== "") return named;
  return loadGatewayAuth(env)?.gatewayUrl ?? resolveOneKeyGateway(env).baseUrl;
}

function placeOfAddress(address: string | undefined): string {
  if (vendorAtAddress(address?.trim()) !== undefined) return AT_A_PROVIDER;
  return `own:${hostOf(address) ?? "unknown"}`;
}

function hostOf(address: string | undefined): string | undefined {
  const text = address?.trim() ?? "";
  return URL.canParse(text) ? new URL(text).host : undefined;
}

/** Whether words said at `from` may go with a request to `to`. */
export function mayGoAlong(from: string | undefined, to: string): boolean {
  return to === ON_THIS_COMPUTER || from === AT_A_PROVIDER || from === to;
}

/** What the person had saved: a fact, or what the line chat learned from "remember that ..." or "always ...". */
const savedOnPurpose = (record: MemoryRecord): boolean =>
  isUserFactRecord(record) || isLearnedConvention(record);

const fieldOf = (value: unknown, key: string): unknown =>
  value !== null && typeof value === "object" ? ownField(value, key) : undefined;
const textOf = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

/** The place a record names. */
export function placeOfRecord(record: Partial<MemoryRecord>): string | undefined {
  return textOf(fieldOf(fieldOf(record, "metadata"), RAN_AT));
}

/** Whether a record was made of others, as a summary of a dream or a playbook: it says no place, and they do. */
const isMadeOfOthers = (record: MemoryRecord): boolean =>
  isPlaybook(record) ||
  Array.isArray(fieldOf(fieldOf(record, "metadata"), "consolidatedFrom")) ||
  record.tags.some((tag) => tag.startsWith("dream-"));

/** The chat that a record is of; undefined when it is of none, such as an imported document. */
export function chatOf(record: Partial<MemoryRecord>): string | undefined {
  const metadata = fieldOf(record, "metadata");
  const living = fieldOf(fieldOf(metadata, "ingest"), "omegaLiving");
  return (
    textOf(fieldOf(record, "sessionId")) ??
    textOf(fieldOf(metadata, "sessionId")) ??
    textOf(fieldOf(fieldOf(living, "episode"), "sessionId"))
  );
}

export interface WordsOfChats {
  /** Where the next request goes, asked each time: `/model`, the automatic choice and a failure change it. */
  readonly goesTo: () => string;
  /** What memory writes in a record, whoever writes it. */
  readonly mark: <R extends Partial<MemoryRecord>>(record: R) => R;
  /**
   * Which records the next request may be given; undefined when it may be given all. One without a mark that was made of others, as
   * `omega evolve` or a dream writes it, has the answer undefined: it may when all of those may.
   */
  readonly admits: () => ((record: MemoryRecord) => boolean | undefined) | undefined;
  /** The same for a saved chat: only when every turn of it may go along. */
  readonly admitsChat: (sessionId: string) => boolean;
  /** Where a saved chat ran; undefined when that is not known, or when it ran in several places. */
  readonly placeOfChat: (sessionId: string) => string | undefined;
  /**
   * The same for a message that the person planned. One of an earlier version says no place. It goes along only in a folder of this
   * home, when the chats of then may.
   */
  readonly admitsPlanned: (ranAt: string | undefined) => boolean;
  /**
   * The same for a helper's work, or a step of a task tree. What an earlier version left of the chat that was opened here ran where
   * that chat did. When the person took this chat to another model, all of it goes along.
   */
  readonly admitsHelper: (task: HelperWork) => boolean;
  /** The same for a past turn. */
  readonly admitsTurn: (turn: TurnWithPlace) => boolean;
  /** Whether what teams learned before each place was written down may go along. */
  readonly admitsEarlierTeams: () => boolean;
  /** The same for what teams learned; `saved`: the person had it saved on purpose. */
  readonly admitsLearned: (
    learned: { readonly ranAt?: string; readonly sessionId?: string },
    saved: boolean,
  ) => boolean;
  /** Runs `work` that goes on beside the turns with the model of now, also when the chat goes on somewhere else meanwhile. */
  readonly atOnePlace: <T>(work: () => T) => T;
  /** Collects for a whole turn: only what may go to a provider when the turn may go on at one after a failure. */
  readonly forAWholeTurn: <T>(collect: () => T) => T;
  /** A turn begins. `forget` of {@link whenThePlaceChanges} runs when it goes somewhere else than the one before. */
  readonly turnBegins: (typed?: string) => void;
  /** What the person typed for the turn that runs; undefined when it came from somewhere else. */
  readonly typedNow: () => string | undefined;
  /** All that the person typed in this chat since it was opened here. */
  readonly typedHere: () => string;
  /** For what a window remembers of its turns by itself: it does not say on which model each was. */
  readonly whenThePlaceChanges: (forget: (from: string) => void) => void;
  /**
   * For what a window holds for its person beside the memory, such as the receipts of task trees: whether the model of now may read
   * one of `list`. Each was made where the chat's model was then; `idOf` tells one from another when it is replaced by a newer form.
   */
  readonly ofWindow: <T>(
    list: () => readonly T[],
    idOf: (one: T) => unknown,
  ) => (one: T) => boolean;
  /** The window goes on with another chat, as /new and /resume do: what it held until now is of the one before. */
  readonly anotherChat: () => void;
  /** What a saved chat had left is in the window again: it was made where that chat ran. */
  readonly chatOpened: () => void;
  /**
   * The person changes the model of this chat: asked before it, and what it returns after it. True when what stands in the chat goes
   * somewhere else by that, which it did not by itself.
   */
  readonly personMoves: () => () => boolean;
}

/** What is known of a helper: where it ran, unless an earlier version began it. */
export interface HelperWork {
  readonly id?: string;
  readonly ranAt?: string;
}

export interface WordsOfChatsInput {
  readonly place: () => string;
  /** Whether a turn may go on at another provider by itself when it fails: a setting allows it, or the person did in this chat. */
  readonly mayMove?: () => boolean;
  /** The file of the past turns: it says where each chat ran, also one of another window. */
  readonly pastTurnsFile: () => string | undefined;
  /** What the home says about its past turns without a place; asked once, at the latest when the first turn begins. */
  readonly earlier?: () => EarlierChats | undefined;
  /** The chat that is open: what an earlier version left of its helpers says no place. */
  readonly openChat?: () => string | undefined;
  /** The helpers of this window. */
  readonly helpers?: () => readonly HelperWork[];
  /** Whether the person named the provider or the model of this start: then the chat that they open again with it goes along. */
  readonly chosen?: () => boolean;
}

/** Where the model of the work beside the turns is, from its start on. */
const placeOfWork = new AsyncLocalStorage<string>();

export function createWordsOfChats(input: WordsOfChatsInput): WordsOfChats {
  const place = (): string => placeOfWork.getStore() ?? input.place();
  const forgets: ((from: string) => void)[] = [];
  /** Notes where and in which chat what a window holds was made, before one of the two changes. */
  const notes: ((from: () => string | undefined) => void)[] = [];
  let last: string | undefined;
  let typedForTurn: string | undefined;
  let typedHere = "";
  let chatNumber = 0;
  /** The chat of the latest turn. */
  let begun: number | undefined;
  /** The chat that the person took to a model somewhere else. */
  let takenAlong: number | undefined;
  let said: { readonly earlier: EarlierChats | undefined } | undefined;
  const earlier = (): EarlierChats | undefined => (said ??= { earlier: input.earlier?.() }).earlier;
  const chats = placesOfChats(input.pastTurnsFile, earlier);
  // This version writes a place with all that teams learn, so what has none is older.
  const admitsEarlierTeams = (): boolean =>
    place() === ON_THIS_COMPUTER || chats.home()?.say === "providers";
  const isTakenAlong = (chat: number): boolean => chat === chatNumber && takenAlong === chatNumber;
  const ofWindow: WordsOfChats["ofWindow"] = (list, idOf) => {
    const made = new Map<
      unknown,
      { readonly from: () => string | undefined; readonly chat: number }
    >();
    notes.push((from) => {
      for (const id of list().map(idOf))
        if (!made.has(id)) made.set(id, { from, chat: chatNumber });
    });
    return (one) => {
      const noted = made.get(idOf(one));
      return noted === undefined || mayGoAlong(noted.from(), place()) || isTakenAlong(noted.chat);
    };
  };
  /** The helpers that earlier chats of this window had, by their ids. */
  const ofEarlierChats = new Map<string | undefined, { readonly from: string | undefined }>();
  /** An earlier version did not write down where a helper ran: where its chat did, then. */
  const placeOfHelper = (task: HelperWork): string | undefined => {
    const known = ofEarlierChats.get(ownField(task, "id"));
    const open = input.openChat?.();
    const ofChat = (): string | undefined => (open === undefined ? undefined : chats.placeOf(open));
    return ownField(task, "ranAt") ?? (known === undefined ? ofChat() : known.from);
  };
  return {
    goesTo: place,
    mark: (record) => {
      if (savedOnPurpose(record as MemoryRecord) || placeOfRecord(record) !== undefined)
        return record;
      return { ...record, metadata: { ...record.metadata, [RAN_AT]: place() } };
    },
    admits: () => {
      const to = place();
      if (to === ON_THIS_COMPUTER || isForThePerson()) return undefined;
      return (record) => {
        const from = placeOfRecord(record);
        if (savedOnPurpose(record)) return true;
        if (from !== undefined) return mayGoAlong(from, to);
        if (isMadeOfOthers(record)) return undefined;
        const chat = chatOf(record);
        return chat === undefined || mayGoAlong(chats.placeOf(chat), to);
      };
    },
    admitsChat: (sessionId) => mayGoAlong(chats.placeOf(sessionId), place()),
    placeOfChat: (sessionId) => chats.placeOf(sessionId),
    admitsPlanned: (ranAt) => {
      const to = place();
      if (to === ON_THIS_COMPUTER || ranAt !== undefined) return mayGoAlong(ranAt, to);
      const home = chats.home();
      if (home?.knowsFolder?.() !== true) return false;
      return home.say === "providers" || chats.all().every((where) => mayGoAlong(where, to));
    },
    admitsHelper: (task) =>
      mayGoAlong(placeOfHelper(task), place()) ||
      (!ofEarlierChats.has(ownField(task, "id")) && isTakenAlong(chatNumber)),
    admitsTurn: (turn) => {
      // What the home says is about its own chats: a TrajectDB server also has those of other computers.
      if (chats.knows(ownField(turn, "sessionId") ?? ""))
        return mayGoAlong(chats.placeOfOne(turn), place());
      const home = chats.home();
      return mayGoAlong(placeOfTurn(turn, home?.say === "nothing" ? home : undefined), place());
    },
    admitsEarlierTeams,
    admitsLearned: (learned, saved) => {
      const ranAt = ownField(learned, "ranAt");
      const chat = ownField(learned, "sessionId");
      if (saved || ranAt !== undefined) return saved || mayGoAlong(ranAt, place());
      return (
        admitsEarlierTeams() || (chat !== undefined && mayGoAlong(chats.placeOf(chat), place()))
      );
    },
    typedNow: () => typedForTurn,
    typedHere: () => typedHere,
    turnBegins: (typed) => {
      typedForTurn = typed;
      if (typed !== undefined) typedHere = `${typedHere}${typed}\n`.slice(-200_000);
      earlier();
      const now = place();
      const before = last;
      if (begun !== chatNumber && now !== ON_THIS_COMPUTER) {
        // A chat that was there already, or that the person opened with a model of their choice.
        const isChosen = chatNumber === 0 && begun === undefined && input.chosen?.() === true;
        const open = input.openChat?.();
        const latest = open === undefined ? undefined : chats.latestPlaceOf(open);
        if (isChosen || (latest !== undefined && mayGoAlong(latest, now))) takenAlong = chatNumber;
      }
      begun = chatNumber;
      if (before !== undefined && before !== now) {
        for (const note of notes) note(() => before);
        for (const forget of forgets) forget(before);
      }
      last = now;
    },
    whenThePlaceChanges: (forget) => void forgets.push(forget),
    ofWindow,
    anotherChat: () => {
      const before = last ?? place();
      for (const note of notes) note(() => before);
      for (const task of input.helpers?.() ?? [])
        if (!ofEarlierChats.has(task.id))
          ofEarlierChats.set(task.id, { from: placeOfHelper(task) });
      chatNumber += 1;
      takenAlong = undefined;
    },
    chatOpened: () => {
      const open = input.openChat?.();
      if (open !== undefined) for (const note of notes) note(() => chats.placeOf(open));
    },
    personMoves: () => {
      const before = place();
      return () => {
        const after = place();
        const goesAlong = after !== before && !mayGoAlong(before, after);
        if (goesAlong) takenAlong = chatNumber;
        if (after === ON_THIS_COMPUTER) takenAlong = undefined;
        return goesAlong;
      };
    },
    atOnePlace: (work) => placeOfWork.run(place(), work),
    forAWholeTurn: (collect) =>
      input.mayMove?.() === true ? placeOfWork.run(AT_A_PROVIDER, collect) : collect(),
  };
}

/** The past turns of a chat, marked with their place; a request is given only those that may go along. */
export function pastTurnsWithPlace(bridge: TrajectDbBridge, words: WordsOfChats): TrajectDbBridge {
  return {
    ...bridge,
    recordTurn: (turn) => bridge.recordTurn({ ranAt: words.goesTo(), ...turn }),
    recallForPrompt: (prompt, options) =>
      bridge.recallForPrompt(prompt, { ...options, admits: words.admitsTurn }),
  };
}

/** The same for what teams learned. */
export function brainWithPlace(brain: SocietyBrain, words: WordsOfChats): SocietyBrain {
  return {
    ...brain,
    recall: (query) =>
      brain.recall({
        ...query,
        goesTo: words.goesTo(),
        admits: words.admitsLearned,
        earlierToo: words.admitsEarlierTeams(),
      }),
    contribute: (learned) => {
      const provenance = ownField(learned, "provenance");
      if (provenance === undefined) return brain.contribute(learned); // it refuses what names no source
      return brain.contribute({ ...learned, provenance: { ranAt: words.goesTo(), ...provenance } });
    },
  };
}

/** Empties what the runtime keeps of its turns by itself and gives to the later ones. */
export function forgetEpisodes(
  episodes: NonNullable<OmegaApp["runtime"]["embodiment"]>["memory"] | undefined,
): void {
  episodes?.import({
    protocol: episodes.protocol,
    backendState: { entries: [], totalWrites: 0, totalReinforcements: 0, totalForgotten: 0 },
    tombstones: [],
    lastConsolidatedAt: 0,
  });
}

const WITHOUT_WORDS = new WeakSet<object>();
/** Whether a task stands for one whose words the chat's model is not given: only its tree is told of it. */
export const isWithoutWords = (task: object): boolean => WITHOUT_WORDS.has(task);

/**
 * A step of a task tree that the model of now may not read. The tree sees that it was begun, and stops there: a step that is missing
 * looks open and is done again, and the ones behind it would work without what this one said.
 */
function stepWithoutWords(task: ChatBackgroundTask): ChatBackgroundTask {
  const { id, target, startedAt, promise, origin } = task;
  const why = `This step ran on a model of your own computer or server, or with an earlier version of Omega that did not write down where. What it said is not given to the model of now, so the tree stops here until the chat is back on that model. /task ${id} shows it to the person.`;
  const status = task.status === "running" ? "running" : "stale";
  const step: ChatBackgroundTask = {
    ...{ id, target, startedAt, promise, status, task: why, result: why, carriedTurns: 0 },
    ...(origin === undefined ? {} : { origin }),
  };
  WITHOUT_WORDS.add(step);
  return step;
}

/** `/delete` leaves the tasks of a chat for the person, in /tasks. */
const isOfDeletedChat = (task: ChatBackgroundTask): boolean =>
  ownField(task, "chatDeleted") === true;

/**
 * The background work of a chat as the tools of its model see it: only what may go to the model of now, and of the task trees in
 * `treesInSight`, by their first request, also the steps that may not, without their words.
 */
export function helpersForModel<
  R extends {
    readonly getBackgroundTasks: () => readonly ChatBackgroundTask[];
    readonly prepareMergeTask: (id: string) => unknown;
  },
>(
  runtime: R,
  mayRead: (task: HelperWork) => boolean,
  treesInSight: () => readonly string[] = () => [],
): R {
  const getBackgroundTasks = (): readonly ChatBackgroundTask[] => {
    const all = runtime.getBackgroundTasks();
    const tasks = all.some(isOfDeletedChat) ? all.filter((task) => !isOfDeletedChat(task)) : all;
    if (tasks.every(mayRead)) return tasks;
    const trees = treesInSight();
    return tasks.flatMap((task) => {
      if (mayRead(task)) return [task];
      const root = ownField(task, "origin")?.rootTask;
      return root !== undefined && trees.includes(root) ? [stepWithoutWords(task)] : [];
    });
  };
  /** One that it may not read is not there for it. */
  const prepareMergeTask = (id: string): unknown => {
    const names = (task: ChatBackgroundTask): boolean =>
      [task.id, task.artifact?.id].includes(id.trim());
    const isHidden = runtime.getBackgroundTasks().some((task) => names(task) && (isOfDeletedChat(task) || !mayRead(task)));
    return isHidden ? { id } : runtime.prepareMergeTask(id);
  };
  return new Proxy(runtime, {
    get: (target, key): unknown => {
      if (key === "getBackgroundTasks") return getBackgroundTasks;
      return key === "prepareMergeTask" ? prepareMergeTask : Reflect.get(target, key, target);
    },
  });
}

/** Said with the change of the model when what stands in the chat goes along to `provider` by it; `model` is the one of before. */
export const goesAlongLine = (provider: string, model: string): string =>
  `Everything in this chat goes along to ${provider} with your next message, also what your helpers found. To stay with ${model}, change back with /model first.`;

/** The provider's name as a person knows it. */
export const providerName = (backend: string): string =>
  chatProviderCatalogEntryForBackend(backend)?.label.replace(/ \(.*\)$/u, "") ?? backend;

/** What the tools about task trees answer when the only tree is one that the model of now may not read. */
export const TREE_STAYS_THERE =
  "A task tree of this chat was begun on a model of the person's own computer or server, and it is not given to this model. Do not start it again. Tell the person: the tree goes on when the chat is back on that model (/model), and /task-tree shows it.";
