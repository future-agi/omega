import { describe, expect, it } from "vitest";
import { spawnCapture } from "./hub-runner.js";

describe("spawnCapture", () => {
  it("keeps characters whole when the bytes of both streams arrive one at a time", async () => {
    const script = (text: string, stream: string) =>
      `{const bytes=Buffer.from("${Buffer.from(text).toString("hex")}","hex");let i=0;const timer=setInterval(()=>{if(i<bytes.length)process.${stream}.write(bytes.subarray(i,++i));else clearInterval(timer)},5)}`;
    const run = await spawnCapture(["-e", script("咖啡", "stdout") + script("🏢ü", "stderr")], {
      cwd: process.cwd(),
      env: process.env,
      timeoutMs: 30_000,
    });
    expect(run.code).toBe(0);
    expect([...run.output].sort()).toEqual([..."咖啡🏢ü"].sort());
    expect(run.output).toBe(run.chunks.map((chunk) => chunk.text).join(""));
  });
});
