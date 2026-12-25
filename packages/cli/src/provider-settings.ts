/**
 * What belongs to a provider's key: the address it is sent to, and what says how it is used. A program that gets the key without its
 * address sends it to the provider's own one, so whatever hands a key on hands these on with it, or says which one it left out.
 *
 * The same file stands in packages/studio (what an agent process gets), packages/agent-server (the auth worker) and packages/cli (omega deploy
 * and omega doctor), so that none of it is a public export; studio's provider-settings.test.ts holds the three together.
 *
 * One short list per provider, only names that a library reads; the library stands behind each address. An adapter that names a key has to
 * have it in here (provider-settings.test.ts).
 */
export interface ProviderKeySettings {
  readonly keys: readonly string[];
  /** Where the key goes. The provider's own library reads the first one, frameworks and routers the others. */
  readonly address: readonly string[];
  /** The provider's own hosts, which get the key when no address is given. None: without an address the key does not leave for a provider. */
  readonly home?: readonly string[];
  /** How the key is used there: organization, project, version, deployment, proxy, headers. */
  readonly beside?: readonly string[];
}

export const PROVIDER_KEY_SETTINGS: readonly ProviderKeySettings[] = Object.freeze([
  {
    keys: ["OPENAI_API_KEY"],
    address: [
      "OPENAI_BASE_URL", // openai
      "OPENAI_API_BASE", // langchain-openai, litellm, crewai
      "OPENAI_WEBSOCKET_BASE_URL", // openai-agents
    ],
    home: ["api.openai.com"],
    beside: [
      "OPENAI_ORG_ID",
      "OPENAI_ORGANIZATION",
      "OPENAI_PROJECT_ID",
      "OPENAI_PROJECT",
      "OPENAI_API_TYPE",
      "OPENAI_API_VERSION",
      "OPENAI_PROXY",
      "OPENAI_CUSTOM_HEADERS",
      // The OpenAI Agents SDK sends its traces to OpenAI with this key, whatever the address, unless this is set.
      "OPENAI_AGENTS_DISABLE_TRACING",
    ],
  },
  {
    keys: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"],
    address: [
      "ANTHROPIC_BASE_URL", // anthropic
      "ANTHROPIC_API_URL", // langchain-anthropic
      "ANTHROPIC_API_BASE", // litellm
    ],
    home: ["api.anthropic.com"],
    beside: ["ANTHROPIC_PROXY", "ANTHROPIC_CUSTOM_HEADERS"],
  },
  {
    keys: ["GOOGLE_API_KEY", "GEMINI_API_KEY"],
    address: [
      "GOOGLE_GEMINI_BASE_URL", // google-genai
      "GOOGLE_VERTEX_BASE_URL", // google-genai
      "GEMINI_API_BASE", // litellm
    ],
    home: ["generativelanguage.googleapis.com"],
    beside: [
      "GOOGLE_GENAI_USE_VERTEXAI",
      "GOOGLE_GENAI_USE_ENTERPRISE",
      "GOOGLE_CLOUD_PROJECT",
      "GOOGLE_CLOUD_LOCATION",
      "GOOGLE_GENAI_DEFAULT_HEADERS",
    ],
  },
  {
    keys: ["AZURE_OPENAI_API_KEY", "AZURE_OPENAI_AD_TOKEN"],
    address: [
      "AZURE_OPENAI_ENDPOINT", // openai
      "AZURE_OPENAI_BASE_PATH", // @langchain/openai
      "AZURE_OPENAI_API_INSTANCE_NAME", // @langchain/openai
    ],
    beside: [
      "AZURE_OPENAI_API_VERSION",
      "OPENAI_API_VERSION",
      "OPENAI_API_TYPE",
      "AZURE_OPENAI_DEPLOYMENT",
      "AZURE_OPENAI_API_DEPLOYMENT_NAME",
    ],
  },
  {
    keys: ["AZURE_API_KEY"],
    address: [
      "AZURE_API_BASE", // litellm, crewai
      "AZURE_ENDPOINT", // crewai
      "AZURE_OPENAI_ENDPOINT", // crewai
      "AZURE_RESOURCE_NAME", // @ai-sdk/azure
    ],
    beside: ["AZURE_API_VERSION"],
  },
  {
    keys: ["LANGSMITH_API_KEY", "LANGCHAIN_API_KEY"],
    address: [
      "LANGSMITH_ENDPOINT", // langsmith
      "LANGCHAIN_ENDPOINT", // langsmith
      "LANGCHAIN_BASE_URL", // langsmith, its newer client
      "LANGSMITH_BASE_URL", // litellm
    ],
    home: ["api.smith.langchain.com"],
    beside: [
      "LANGSMITH_PROJECT",
      "LANGCHAIN_PROJECT",
      "LANGSMITH_WORKSPACE_ID",
      "LANGSMITH_TENANT_ID",
      "LANGCHAIN_CUSTOM_HEADERS",
    ],
  },
  {
    keys: ["OPENROUTER_API_KEY"],
    address: ["OPENROUTER_BASE_URL" /* crewai */, "OPENROUTER_API_BASE" /* litellm */],
    home: ["openrouter.ai"],
  },
  {
    keys: ["DEEPSEEK_API_KEY"],
    address: [
      "DEEPSEEK_BASE_URL" /* crewai */,
      "DEEPSEEK_API_BASE" /* langchain-deepseek, litellm */,
    ],
    home: ["api.deepseek.com"],
  },
  {
    keys: ["GROQ_API_KEY"],
    address: ["GROQ_BASE_URL" /* groq */, "GROQ_API_BASE" /* langchain-groq, litellm */],
    home: ["api.groq.com"],
  },
  {
    keys: ["MISTRAL_API_KEY"],
    address: ["MISTRAL_BASE_URL" /* langchain-mistralai */, "MISTRAL_API_BASE" /* litellm */],
    home: ["api.mistral.ai", "codestral.mistral.ai"],
  },
  {
    keys: ["XAI_API_KEY"],
    address: ["XAI_API_BASE" /* langchain-xai, litellm */],
    home: ["api.x.ai"],
  },
  {
    keys: ["TOGETHER_API_KEY"],
    address: ["TOGETHER_BASE_URL" /* together */, "TOGETHER_API_BASE" /* langchain-together */],
    home: ["api.together.ai", "api.together.xyz"],
  },
  {
    keys: ["FIREWORKS_API_KEY"],
    address: [
      "FIREWORKS_BASE_URL" /* fireworks */,
      "FIREWORKS_API_BASE" /* langchain-fireworks, litellm */,
    ],
    home: ["api.fireworks.ai"],
  },
  {
    keys: ["CO_API_KEY", "COHERE_API_KEY"],
    address: [
      "CO_API_URL" /* cohere */,
      "CO_BASE_URL" /* pydantic-ai */,
      "COHERE_API_BASE" /* litellm */,
    ],
    home: ["api.cohere.com"],
  },
  {
    keys: ["CEREBRAS_API_KEY"],
    address: ["CEREBRAS_BASE_URL" /* crewai */, "CEREBRAS_API_BASE" /* litellm */],
    home: ["api.cerebras.ai"],
  },
  {
    keys: ["DASHSCOPE_API_KEY"],
    address: ["DASHSCOPE_BASE_URL" /* crewai */, "DASHSCOPE_API_BASE" /* litellm */],
    home: ["dashscope-intl.aliyuncs.com", "dashscope.aliyuncs.com"],
  },
  {
    keys: ["DEEPINFRA_API_KEY"],
    address: ["DEEPINFRA_BASE_URL" /* crewai */, "DEEPINFRA_API_BASE" /* litellm */],
    home: ["api.deepinfra.com"],
  },
  {
    keys: ["MOONSHOTAI_API_KEY", "MOONSHOT_API_KEY"],
    address: ["MOONSHOTAI_BASE_URL" /* pydantic-ai */, "MOONSHOT_API_BASE" /* litellm */],
    home: ["api.moonshot.ai"],
  },
  {
    keys: ["SAMBANOVA_API_KEY"],
    address: ["SAMBANOVA_BASE_URL" /* pydantic-ai */, "SAMBANOVA_API_BASE" /* litellm */],
    home: ["api.sambanova.ai"],
  },
  {
    keys: ["HEROKU_INFERENCE_KEY", "HEROKU_API_KEY"],
    address: ["HEROKU_INFERENCE_URL" /* pydantic-ai */, "HEROKU_API_BASE" /* litellm */],
    home: ["us.inference.heroku.com"],
  },
  {
    keys: ["OLLAMA_API_KEY"],
    address: [
      "OLLAMA_BASE_URL" /* pydantic-ai */,
      "OLLAMA_HOST" /* ollama */,
      "OLLAMA_API_BASE" /* litellm */,
    ],
  },
] satisfies readonly ProviderKeySettings[]);

const namesOf = ({ address, beside }: ProviderKeySettings): string[] => [
  ...address,
  ...(beside ?? []),
];
const SETTING_NAMES: ReadonlySet<string> = new Set(PROVIDER_KEY_SETTINGS.flatMap(namesOf));
const ADDRESS_NAMES: ReadonlySet<string> = new Set(
  PROVIDER_KEY_SETTINGS.flatMap(({ address }) => address),
);
/** Whether `name` is one of the settings above. Spelled exactly, as the libraries read it. */
export const isProviderSetting = (name: string): boolean => SETTING_NAMES.has(name);
/** Whether `name` says where a key goes. */
export const isProviderAddress = (name: string): boolean => ADDRESS_NAMES.has(name);

/** A variable's value, or undefined when it has none. A blank one counts as none: the libraries then use their own default. */
export type EnvironmentValue = (name: string) => string | undefined;
const isSet = (value: string | undefined): value is string =>
  value !== undefined && value.trim() !== "";

/** The settings of `keys` that have a value in `valueOf`, in the list's order. */
export function providerSettingsBeside(
  keys: Iterable<string>,
  valueOf: EnvironmentValue,
): string[] {
  const handed = new Set(keys);
  const rows = PROVIDER_KEY_SETTINGS.filter((row) => row.keys.some((key) => handed.has(key)));
  return [...new Set(rows.flatMap(namesOf))].filter((name) => isSet(valueOf(name)));
}

/** The host that the address `name` gives, unless it is the provider's own or cannot be read. */
export function otherHostOf(name: string, value: string | undefined): string | undefined {
  const host = isSet(value) ? hostOf(value) : undefined;
  const own = PROVIDER_KEY_SETTINGS.filter(({ address }) => address.includes(name));
  return host === undefined ||
    own.length === 0 ||
    own.some(({ home }) => home?.includes(host) === true)
    ? undefined
    : host;
}

/** A key that is handed on without a setting that is set where it comes from. */
export interface KeyWithoutSettings {
  readonly key: string;
  /** The address that is set and left out, when the key would go to the provider's own host for it. */
  readonly address?: { readonly name: string; readonly home: string };
  /** The other settings that are left out. An address with the same host as one that is given is none: nothing changes without it. */
  readonly settings: readonly string[];
  /** The address among them that the provider's own library reads, and it reads no other. */
  readonly libraryReads?: string;
}

/** The keys a program gets (`given`) without a setting that is set where the key comes from (`set`). */
export function keysWithoutTheirSettings(
  keys: Iterable<string>,
  given: EnvironmentValue,
  set: EnvironmentValue,
): KeyWithoutSettings[] {
  const handed = new Set(keys);
  return PROVIDER_KEY_SETTINGS.flatMap((row) => {
    const left = (name: string): boolean => isSet(set(name)) && !isSet(given(name));
    const place = (value: string): string => hostOf(value) ?? value.trim();
    const known = new Set(
      row.address.flatMap((name) => (isSet(given(name)) ? [place(given(name)!)] : [])),
    );
    const out = row.address.filter(
      (name) => left(name) && row.home?.includes(place(set(name)!)) !== true,
    );
    // Without any address the key goes home. With one, it still does for the provider's own library, which reads the first name only.
    const lost =
      row.home === undefined
        ? undefined
        : known.size === 0
          ? out[0]
          : out.find((name) => name === row.address[0] && !known.has(place(set(name)!)));
    if (lost !== undefined) known.add(place(set(lost)!));
    const settings = [
      ...out.filter(
        (name) =>
          name !== lost &&
          ((name === row.address[0] && row.home !== undefined) || !known.has(place(set(name)!))),
      ),
      ...(row.beside ?? []).filter(left),
    ];
    if (lost === undefined && settings.length === 0) return [];
    const address = lost === undefined ? {} : { address: { name: lost, home: row.home![0]! } };
    return row.keys
      .filter((key) => handed.has(key) && isSet(given(key)))
      .map((key) => ({
        key,
        ...address,
        settings,
        ...(row.home !== undefined && settings.includes(row.address[0]!)
          ? { libraryReads: row.address[0]! }
          : {}),
      }));
  });
}

/** A list of names that is exact as it is written: the project's `bridge.env`, or the operator's. */
export interface NameList {
  readonly name: "bridge.env" | "OMEGA_BRIDGE_ENV_PASSTHROUGH";
  readonly names: readonly string[];
}

/**
 * What `omega serve` and `omega doctor` say when `lists` name a key and not the address that is set for it: where the key goes, and the two
 * ways out, each with a line to copy. The agent is started with exactly the names of its lists. `known`: what the project sets itself has been
 * looked at; before that it may still have an address of its own.
 */
export function addressLeftOut(
  lists: readonly NameList[],
  key: string,
  { name, home }: { readonly name: string; readonly home: string },
  known = false,
): { readonly message: string; readonly hint: string } {
  const lines = lists.map((list) => {
    const complete = [...list.names, name];
    return list.name === "bridge.env"
      ? `"env": [${complete.map((item) => JSON.stringify(item)).join(", ")}] in omega.studio.json`
      : `${list.name}=${complete.join(",")}`;
  });
  return {
    message: `${key} and the prompts go to ${home}${known ? "" : ", unless the project sets an address of its own"}: ${lists.map((list) => list.name).join(" and ")} ${lists.length > 1 ? "name" : "names"} the key but not ${name}, which is set here.`,
    hint: `To use that address, name it too: ${lines.join(", and ")}. If ${home} is meant, start omega serve with ${name}= (empty).`,
  };
}

function hostOf(value: string): string | undefined {
  try {
    return new URL(value.trim()).hostname.toLowerCase() || undefined;
  } catch {
    return undefined;
  }
}
