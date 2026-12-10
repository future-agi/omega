export const TERMINAL_BENCH_ASSET_GROUNDING_PREFLIGHT_PROTOCOL =
  "omega-terminal-bench-asset-grounding-preflight/v0" as const;

export const TERMINAL_BENCH_INITIAL_ASSET_PREFLIGHT_THRESHOLD = 50;

export interface TerminalBenchBridgeAssetGroundingPreflightCommand {
  readonly inner: string;
  readonly preview: string;
}

export interface TerminalBenchInitialAssetGroundingPreflightSelectionOptions {
  readonly highCardinalityThreshold?: number;
  readonly integrityViolationCount?: number;
}

export interface TerminalBenchInitialAssetGroundingPreflightInstructionInput {
  readonly commandPreview: string;
  readonly exitCode: number | undefined;
  readonly timedOut: boolean;
  readonly outputPreview: string;
}

export function selectTerminalBenchInitialAssetGroundingPreflightToken(
  assetTokens: readonly string[],
  options: TerminalBenchInitialAssetGroundingPreflightSelectionOptions = {}
): string | undefined {
  const threshold = Math.max(0, Math.floor(options.highCardinalityThreshold ?? TERMINAL_BENCH_INITIAL_ASSET_PREFLIGHT_THRESHOLD));
  if ((options.integrityViolationCount ?? 0) > 0 || assetTokens.length <= threshold) {
    return undefined;
  }
  return assetTokens.find((token) => typeof token === "string" && token.trim().length > 0);
}

export function createTerminalBenchBridgeAssetGroundingPreflightCommand(
  assetToken: string
): TerminalBenchBridgeAssetGroundingPreflightCommand {
  const inner = [
    `asset='${shellSafeAssetToken(assetToken)}'`,
    `p=$(find /app . -name "$asset" -print -quit 2>/dev/null | head -n 1)`,
    `printf "%s\\n" "$p"`,
    `test -n "$p"`,
    `stat "$p"`,
    `file "$p" 2>/dev/null || true`,
    `case "$p" in *.ckpt|*.bin|*.pt|*.pth|*.safetensors|*.gguf) wc -c "$p"; head -c 64 "$p" | od -An -tx1 -N64 ;; *) head -n 3 "$p"; wc -l "$p" 2>/dev/null || true ;; esac`
  ].join("; ");
  return {
    inner,
    preview: `bash -lc ${shellQuoteForPreview(inner)}`
  };
}

export function createTerminalBenchInitialAssetGroundingPreflightInstructions(
  input: TerminalBenchInitialAssetGroundingPreflightInstructionInput
): string {
  return [
    "Bridge initial asset-grounding preflight:",
    "The bridge already ran one sampled supplied-asset inspection command before your first turn. Use this concrete read-only asset context instead of paging through the asset directory.",
    "This preflight is not final proof. Your final verificationCommand must still be a task-shaped verifier command that you run with terminal.exec after implementation.",
    `preflightCommand: ${input.commandPreview}`,
    `preflightStatus: exitCode=${input.exitCode}, timedOut=${input.timedOut ? "true" : "false"}`,
    `preflightOutputPreview:\n${input.outputPreview}`,
    "When assets exist, cite this sampled asset filename/records in assetGrounding and run a verifier/probe that exercises asset-backed behavior before emitting OMEGA_TB_VERIFICATION."
  ].join("\n");
}

function shellSafeAssetToken(value: string): string {
  return value.replace(/'/g, "'\\''");
}

function shellQuoteForPreview(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}
