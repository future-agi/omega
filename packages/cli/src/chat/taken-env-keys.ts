/**
 * The key variables that were taken out of a chat's environment because the person said no to them and saved another key
 * (`dropRefusedEnvKeys`). That no is about who pays for the chat. A tool server or a custom provider whose own settings
 * name the variable still gets it, and so does the chat that `/cd` starts, which asks the same question again.
 */
const TAKEN = new WeakMap<NodeJS.ProcessEnv, Record<string, string>>();

/** Takes `name` out of `env` and keeps its value here. */
export function takeEnvKey(env: NodeJS.ProcessEnv, name: string): void {
  const value = Object.hasOwn(env, name) ? env[name] : undefined;
  if (value !== undefined) TAKEN.set(env, { ...TAKEN.get(env), [name]: value });
  Reflect.deleteProperty(env, name);
}

/** The variable `name` for a tool server or a custom provider whose settings ask for it. */
export function toolServerVariable(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const taken = TAKEN.get(env);
  return env[name] ?? (taken !== undefined && Object.hasOwn(taken, name) ? taken[name] : undefined);
}

/** The environment as the person started it, for a chat that takes over this terminal. */
export function envBeforeTaking(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const taken = TAKEN.get(env);
  return taken === undefined ? env : { ...taken, ...env };
}
