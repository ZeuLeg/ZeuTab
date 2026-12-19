import { describe, expect, test } from "vitest";
import {
  createCallRecorder,
  createDeferred,
  createDeterministicOperationQueue,
  mutationOutcome,
  TestMutationOutcome,
} from "./support/deterministic-operations.js";

describe("deterministic test primitives", () => {
  test("deferred promises resolve only when explicitly released", async () => {
    const deferred = createDeferred();
    const values = [];

    void deferred.promise.then((value) => values.push(value));
    await Promise.resolve();
    expect(values).toEqual([]);
    expect(deferred.settled).toBe(false);

    deferred.resolve("done");
    await deferred.promise;

    expect(values).toEqual(["done"]);
    expect(deferred.settled).toBe(true);
  });

  test("deferred promises can inject a fatal rejection", async () => {
    const deferred = createDeferred();
    const error = new Error("fatal failure");

    deferred.reject(error);

    await expect(deferred.promise).rejects.toBe(error);
    expect(deferred.settled).toBe(true);
  });

  test("operation queue returns scripted semantic outcomes in order", async () => {
    const queue = createDeterministicOperationQueue([
      mutationOutcome(TestMutationOutcome.SUCCESS),
      mutationOutcome(TestMutationOutcome.TRANSIENT_EXHAUSTED),
      mutationOutcome(TestMutationOutcome.TAB_GONE),
      mutationOutcome(TestMutationOutcome.WINDOW_GONE),
      mutationOutcome(TestMutationOutcome.FATAL, { error: "boom" }),
    ]);

    await expect(queue.run("first")).resolves.toEqual({ kind: "success" });
    await expect(queue.run("second")).resolves.toEqual({
      kind: "transient-exhausted",
    });
    await expect(queue.run("third")).resolves.toEqual({ kind: "tab-gone" });
    await expect(queue.run("fourth")).resolves.toEqual({ kind: "window-gone" });
    await expect(queue.run("fifth")).resolves.toEqual({
      kind: "fatal",
      error: "boom",
    });

    expect(queue.calls).toEqual([
      ["first"],
      ["second"],
      ["third"],
      ["fourth"],
      ["fifth"],
    ]);
    expect(queue.remaining()).toBe(0);
  });

  test("operation queue can model delayed completion", async () => {
    const deferred = createDeferred();
    const queue = createDeterministicOperationQueue([() => deferred.promise]);
    const operation = queue.run(7);
    let settled = false;
    void operation.finally(() => {
      settled = true;
    });

    await Promise.resolve();
    expect(settled).toBe(false);

    deferred.resolve(mutationOutcome(TestMutationOutcome.SUCCESS));
    await expect(operation).resolves.toEqual({ kind: "success" });
    expect(settled).toBe(true);
  });

  test("call recorder preserves arguments and delegates deterministically", () => {
    const recorder = createCallRecorder((left, right) => left + right);

    expect(recorder.call(2, 3)).toBe(5);
    expect(recorder.call(10, -4)).toBe(6);
    expect(recorder.calls).toEqual([
      [2, 3],
      [10, -4],
    ]);
  });

  test("semantic outcome helper keeps the validated kind authoritative", () => {
    expect(
      mutationOutcome(TestMutationOutcome.TAB_GONE, {
        kind: TestMutationOutcome.FATAL,
        tabId: 7,
      })
    ).toEqual({
      kind: TestMutationOutcome.TAB_GONE,
      tabId: 7,
    });
  });

  test("semantic outcome helper rejects unknown outcome kinds", () => {
    expect(() => mutationOutcome("unknown")).toThrow(
      "Unknown test mutation outcome: unknown"
    );
  });
});
