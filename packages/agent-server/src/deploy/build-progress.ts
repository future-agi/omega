// Output only: one line per distinct numbered BuildKit step through the existing deploy logger.
// Never forward internal steps, command output, progress counters, or terminal control sequences.
export function buildProgress(log: (line: string) => void): (line: string) => void {
  const emitted = new Set<string>();
  return (line) => {
    if (!/^#\d+ \[(?:[^\]\r\n]+ )?\d+\/\d+\] [^\r\n]+$/.test(line) || /[\u0000-\u001f\u007f-\u009f]/.test(line)) return;
    if (emitted.has(line)) return;
    emitted.add(line);
    // A quiet RUN may emit nothing until completion: do not defer its header behind a time window.
    log(line);
  };
}
