import { totalmem } from "node:os";

/** One model of Ollama's public list (ollama.com/library/qwen3), and the memory a computer needs to run it with Omega. */
interface OllamaModelSize {
  readonly model: string;
  /** What `ollama pull` downloads, as the public list states it. */
  readonly download: string;
  /** The computer's memory from which this model is suggested, in GB. */
  readonly memoryGb: number;
}

/**
 * Models that can call tools, largest first. Loaded with the 32,768-token window Omega asks Ollama for they take
 * 15.0, 10.4, 7.6, 5.3 and 4.4 GB (measured with `/api/ps`), so each one leaves the computer about a third of its memory.
 */
const SUGGESTED_OLLAMA_MODELS: readonly OllamaModelSize[] = [
  { model: "qwen3:14b", download: "9.3 GB", memoryGb: 24 },
  { model: "qwen3:8b", download: "5.2 GB", memoryGb: 16 },
  { model: "qwen3:4b", download: "2.5 GB", memoryGb: 12 },
  { model: "qwen3:1.7b", download: "1.4 GB", memoryGb: 8 },
  { model: "qwen3:0.6b", download: "523 MB", memoryGb: 0 },
];

/** The model to suggest when Ollama has none: what to pull, and why that one. */
export interface OllamaModelSuggestion {
  readonly model: string;
  /** `5.2 GB to download, fits the memory of this computer`; without the second part when Ollama runs elsewhere. */
  readonly note: string;
}

/**
 * The model to suggest for an Ollama at `origin` that has none: the largest of the list above that fits the memory of
 * this computer. The memory of another computer (`OLLAMA_HOST`) is not known, so that one gets the middle of the list.
 */
export function suggestedOllamaModel(
  origin: string,
  memoryBytes: number = totalmem(),
): OllamaModelSuggestion {
  if (!isThisComputer(origin)) {
    return { model: "qwen3:4b", note: "2.5 GB to download" };
  }
  const fits =
    SUGGESTED_OLLAMA_MODELS.find((entry) => memoryBytes >= entry.memoryGb * 1e9) ??
    SUGGESTED_OLLAMA_MODELS[SUGGESTED_OLLAMA_MODELS.length - 1]!;
  return {
    model: fits.model,
    note: `${fits.download} to download, fits the memory of this computer`,
  };
}

function isThisComputer(origin: string): boolean {
  return /^https?:\/\/(?:localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1?\])(?::\d+)?$/iu.test(
    origin,
  );
}
