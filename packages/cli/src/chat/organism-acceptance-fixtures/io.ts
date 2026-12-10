export interface CapturedOutput {
  readonly stdout: { write(value: string): boolean };
  readonly text: () => string;
}

export function captureOutput(): CapturedOutput {
  const buffer: string[] = [];
  return {
    stdout: {
      write(value: string): boolean {
        buffer.push(value);
        return true;
      },
    },
    text: () => buffer.join(""),
  };
}

export async function* scriptedLines(lines: readonly string[]): AsyncIterable<string> {
  for (const line of lines) {
    yield line;
  }
}

export function parseJsonLines<T>(text: string, prefix: string): T[] {
  return text
    .split("\n")
    .filter((line) => line.startsWith(prefix))
    .map((line) => JSON.parse(line) as T);
}

export function findJsonLine<T>(text: string, prefix: string): T | undefined {
  const line = text.split("\n").find((candidate) => candidate.startsWith(prefix));
  return line === undefined ? undefined : JSON.parse(line) as T;
}

export function requireJsonLine<T>(text: string, prefix: string, message: string): T {
  const parsed = findJsonLine<T>(text, prefix);
  if (parsed === undefined) {
    throw new Error(message);
  }
  return parsed;
}
