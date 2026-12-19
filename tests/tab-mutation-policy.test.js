import { describe, expect, test, vi } from "vitest";
import {
  DEFAULT_TAB_MUTATION_RETRY_POLICY,
  MutationOutcomeKind,
  runTabMutationWithRetry,
} from "../dist/src/tab-mutation-policy.js";
import {
  createCallRecorder,
  createDeferred,
  createDeterministicOperationQueue,
} from "./support/deterministic-operations.js";

const transientError = () =>
  new Error("Tabs cannot be edited right now (user may be dragging a tab).");

describe("runTabMutationWithRetry", () => {
  test("reports success after one completed attempt", async () => {
    const operation = createDeterministicOperationQueue(["done"]);

    await expect(runTabMutationWithRetry(() => operation.run())).resolves.toEqual({
      kind: MutationOutcomeKind.SUCCESS,
      attempts: 1,
      value: "done",
    });
    expect(operation.calls).toHaveLength(1);
  });

  test("does not settle a delayed mutation before Chrome resolves it", async () => {
    const deferred = createDeferred();
    const operation = createDeterministicOperationQueue([() => deferred.promise]);
    const pending = runTabMutationWithRetry(() => operation.run());
    let settled = false;
    void pending.finally(() => {
      settled = true;
    });

    await Promise.resolve();
    expect(settled).toBe(false);

    deferred.resolve("complete");
    await expect(pending).resolves.toEqual({
      kind: MutationOutcomeKind.SUCCESS,
      attempts: 1,
      value: "complete",
    });
    expect(settled).toBe(true);
  });

  test("retries the documented transient edit conflict and then succeeds", async () => {
    const operation = createDeterministicOperationQueue([
      () => Promise.reject(transientError()),
      "done",
    ]);
    const sleeper = createCallRecorder(() => Promise.resolve());

    await expect(
      runTabMutationWithRetry(() => operation.run(), {
        sleep: (ms) => sleeper.call(ms),
      })
    ).resolves.toEqual({
      kind: MutationOutcomeKind.SUCCESS,
      attempts: 2,
      value: "done",
    });

    expect(operation.calls).toHaveLength(2);
    expect(sleeper.calls).toEqual([
      [DEFAULT_TAB_MUTATION_RETRY_POLICY.retryDelayMs],
    ]);
  });

  test("returns transient-exhausted after the finite retry budget", async () => {
    const operation = createDeterministicOperationQueue(
      Array.from(
        { length: DEFAULT_TAB_MUTATION_RETRY_POLICY.maxAttempts },
        () => () => Promise.reject(transientError())
      )
    );
    const sleeper = createCallRecorder(() => Promise.resolve());

    await expect(
      runTabMutationWithRetry(() => operation.run(), {
        sleep: (ms) => sleeper.call(ms),
      })
    ).resolves.toEqual({
      kind: MutationOutcomeKind.TRANSIENT_EXHAUSTED,
      attempts: DEFAULT_TAB_MUTATION_RETRY_POLICY.maxAttempts,
    });

    expect(operation.calls).toHaveLength(
      DEFAULT_TAB_MUTATION_RETRY_POLICY.maxAttempts
    );
    expect(sleeper.calls).toHaveLength(
      DEFAULT_TAB_MUTATION_RETRY_POLICY.maxAttempts - 1
    );
    expect(operation.remaining()).toBe(0);
  });

  test.each([
    MutationOutcomeKind.TAB_GONE,
    MutationOutcomeKind.WINDOW_GONE,
    MutationOutcomeKind.FATAL,
  ])("returns terminal semantic outcome %s without retrying", async (kind) => {
    const operation = createDeterministicOperationQueue([
      () => Promise.reject(new Error("terminal")),
    ]);
    const classifier = vi.fn().mockResolvedValue(kind);

    await expect(
      runTabMutationWithRetry(() => operation.run(), {
        classifyTerminalError: classifier,
      })
    ).resolves.toEqual({ kind, attempts: 1 });

    expect(operation.calls).toHaveLength(1);
    expect(classifier).toHaveBeenCalledTimes(1);
  });

  test("unknown terminal classifications fail closed as fatal", async () => {
    await expect(
      runTabMutationWithRetry(
        () => Promise.reject(new Error("unexpected")),
        { classifyTerminalError: () => "not-a-real-outcome" }
      )
    ).resolves.toEqual({
      kind: MutationOutcomeKind.FATAL,
      attempts: 1,
    });
  });
});
