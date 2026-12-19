import { MutationOutcomeKind } from "../../dist/src/tab-mutation-policy.js";

export const TestMutationOutcome = MutationOutcomeKind;

export function mutationOutcome(kind, details = {}) {
  if (!Object.values(TestMutationOutcome).includes(kind)) {
    throw new Error(`Unknown test mutation outcome: ${kind}`);
  }
  return { ...details, kind };
}

export function createDeferred() {
  let resolvePromise;
  let rejectPromise;
  let settled = false;

  const promise = new Promise((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });

  return {
    promise,
    resolve(value) {
      if (settled) return;
      settled = true;
      resolvePromise(value);
    },
    reject(error) {
      if (settled) return;
      settled = true;
      rejectPromise(error);
    },
    get settled() {
      return settled;
    },
  };
}

export function createCallRecorder(implementation = () => undefined) {
  const calls = [];
  return {
    calls,
    call(...args) {
      calls.push(args);
      return implementation(...args);
    },
  };
}

export function createDeterministicOperationQueue(initialSteps = []) {
  const steps = [...initialSteps];
  const calls = [];

  return {
    calls,
    push(step) {
      steps.push(step);
    },
    remaining() {
      return steps.length;
    },
    async run(...args) {
      calls.push(args);
      if (steps.length === 0) {
        throw new Error("No scripted operation remains in the deterministic queue");
      }

      const step = steps.shift();
      return typeof step === "function" ? step(...args) : step;
    },
  };
}
