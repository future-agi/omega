import { expect, it, vi } from "vitest";
import { orderedPrior } from "./ordered-prior.js";

it("reports a rejected conversation read instead of projecting values with absent history", async () => {
  const fault = new Error("conversation read failed");
  const fail = vi.fn();
  const projectValues = vi.fn();
  const replayed = vi.fn();
  const ordered = orderedPrior(async () => { throw fault; }, fail);
  ordered.event(projectValues);
  ordered.event(projectValues);
  ordered.notice(replayed);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(fail).toHaveBeenCalledTimes(1);
  expect(fail).toHaveBeenCalledWith(fault);
  expect(projectValues).not.toHaveBeenCalled();
  expect(replayed).not.toHaveBeenCalled();
});

it("stops the async queue even when reporting the failure throws", async () => {
  const readFault = new Error("conversation read failed");
  const fail = vi.fn().mockImplementationOnce(() => { throw new Error("error callback failed"); });
  const project = vi.fn();
  const replayed = vi.fn();
  const ordered = orderedPrior(async () => { throw readFault; }, fail);
  ordered.event(project);
  ordered.event(project);
  ordered.notice(replayed);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(fail).toHaveBeenCalledExactlyOnceWith(readFault);
  expect(project).not.toHaveBeenCalled();
  expect(replayed).not.toHaveBeenCalled();
});
