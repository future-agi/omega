export type ChatRouteCommandPolicyMode = "literal-only" | "mixed" | "parameterized-only";

export interface ChatRouteCommandPolicy {
  readonly protocol: "omega-chat-route-command-policy/v0";
  readonly mode: ChatRouteCommandPolicyMode;
  readonly literalCommands: readonly string[];
  readonly parameterizedCommands: readonly string[];
  readonly parameterTokens: readonly string[];
  readonly runsCommands: false;
  readonly guidance: string;
}

const ROUTE_PARAMETER_PATTERN = /<[^>]+>|\[[^\]]+\]/gu;

export function buildChatRouteCommandPolicy(workflowCommands: readonly string[]): ChatRouteCommandPolicy {
  const literalCommands = workflowCommands.filter((command) => !hasRouteParameter(command));
  const parameterizedCommands = workflowCommands.filter(hasRouteParameter);
  const parameterTokens = dedupe(parameterizedCommands.flatMap(extractRouteParameterTokens));
  const mode: ChatRouteCommandPolicyMode = parameterizedCommands.length === 0
    ? "literal-only"
    : literalCommands.length === 0
      ? "parameterized-only"
      : "mixed";
  return {
    protocol: "omega-chat-route-command-policy/v0",
    mode,
    literalCommands,
    parameterizedCommands,
    parameterTokens,
    runsCommands: false,
    guidance: parameterizedCommands.length === 0
      ? "copy literal commands as shown; route maps do not execute commands"
      : "fill parameter tokens before running parameterized commands; route maps do not execute commands"
  };
}

export function formatChatRouteCommandPolicy(policy: ChatRouteCommandPolicy): string {
  const tokens = policy.parameterTokens.length > 0 ? ` · tokens ${policy.parameterTokens.join(" ")}` : "";
  return `${policy.mode} · ${policy.literalCommands.length} literal · ${policy.parameterizedCommands.length} parameterized · not executed${tokens}`;
}

function hasRouteParameter(command: string): boolean {
  ROUTE_PARAMETER_PATTERN.lastIndex = 0;
  return ROUTE_PARAMETER_PATTERN.test(command);
}

function extractRouteParameterTokens(command: string): string[] {
  ROUTE_PARAMETER_PATTERN.lastIndex = 0;
  return Array.from(command.matchAll(ROUTE_PARAMETER_PATTERN), (match) => match[0]);
}

function dedupe(values: readonly string[]): string[] {
  return [...new Set(values)];
}
