import { describe, expect, it } from "vitest";
import { spawnDocker } from "./docker-runner.js";

describe("docker output that arrives in pieces", () => {
  it("keeps characters whole in the result, in the lines and in the lines of each stream", async () => {
    const text = "Zürich 咖啡 🏢";
    // A full line, then an end inside a character. Both streams get the same bytes, one at a time and in turn.
    const bytes = Buffer.concat([Buffer.from(`${text}\n${text}`), Buffer.from([0xe5])]);
    const script = `const bytes=Buffer.from("${bytes.toString("hex")}","hex");let i=0;const timer=setInterval(()=>{if(i===bytes.length)return clearInterval(timer);const piece=bytes.subarray(i,++i);process.stdout.write(piece);process.stderr.write(piece)},5);`;
    const lines: string[] = [];
    const streams = { stdout: [] as string[], stderr: [] as string[] };

    const result = await spawnDocker(process.execPath)(["-e", script], {
      onLine: (line) => lines.push(line),
      onStreamLine: (stream, line) => streams[stream].push(line),
    });

    const whole = `${text}\n${text}\uFFFD`;
    expect(result).toEqual({ code: 0, stdout: whole, stderr: whole });
    expect(lines.join("")).not.toContain("\uFFFD");
    expect(streams).toEqual({ stdout: whole.split("\n"), stderr: whole.split("\n") });
  });
});
