export type CustomProviderKind = "anthropic" | "openai-compatible";

export interface CustomProviderDef {
  readonly id: string;
  readonly label: string;
  readonly kind: CustomProviderKind;
  readonly baseUrl?: string;
  readonly apiKeyEnv: string;
  readonly defaultModel: string;
  readonly models: readonly string[];
}
