export const MutationOutcomeKind = Object.freeze({
  SUCCESS: "success",
  TRANSIENT_EXHAUSTED: "transient-exhausted",
  TAB_GONE: "tab-gone",
  WINDOW_GONE: "window-gone",
  FATAL: "fatal",
});

export const DOCUMENTED_TRANSIENT_TAB_EDIT_FRAGMENT =
  "Tabs cannot be edited right now (user may be dragging a tab)";

// This is a ZeuTab retry budget, not a Chrome timing guarantee. Chrome
// documents the transient drag/edit conflict but does not guarantee its
// duration or prescribe a magic retry interval.
export const DEFAULT_TAB_MUTATION_RETRY_POLICY = Object.freeze({
  maxAttempts: 4,
  retryDelayMs: 100,
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function errorMessage(error) {
  if (typeof error === "string") return error;
  if (typeof error?.message === "string") return error.message;
  return String(error ?? "");
}

export function isTransientTabEditError(error) {
  return errorMessage(error).includes(DOCUMENTED_TRANSIENT_TAB_EDIT_FRAGMENT);
}

function terminalKind(kind) {
  if (
    kind === MutationOutcomeKind.TAB_GONE ||
    kind === MutationOutcomeKind.WINDOW_GONE ||
    kind === MutationOutcomeKind.FATAL
  ) {
    return kind;
  }
  return MutationOutcomeKind.FATAL;
}

/**
 * Executes one Chrome tab mutation with a finite retry budget for the
 * documented user-drag edit conflict. Terminal failures are classified by the
 * caller so Chrome-specific existence/error checks stay at the adapter edge.
 *
 * @template T
 * @param {() => Promise<T>} operation
 * @param {Object} [options]
 * @param {number} [options.maxAttempts]
 * @param {number} [options.retryDelayMs]
 * @param {(ms: number) => Promise<void>} [options.sleep]
 * @param {(error: unknown) => Promise<string> | string} [options.classifyTerminalError]
 * @returns {Promise<
 *   | { kind: "success", attempts: number, value: T }
 *   | { kind: "transient-exhausted", attempts: number }
 *   | { kind: "tab-gone" | "window-gone" | "fatal", attempts: number }
 * >}
 */
export async function runTabMutationWithRetry(operation, options = {}) {
  const {
    maxAttempts = DEFAULT_TAB_MUTATION_RETRY_POLICY.maxAttempts,
    retryDelayMs = DEFAULT_TAB_MUTATION_RETRY_POLICY.retryDelayMs,
    sleep: sleepFn = sleep,
    classifyTerminalError = () => MutationOutcomeKind.FATAL,
  } = options;

  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new TypeError("maxAttempts must be a positive integer");
  }
  if (!Number.isFinite(retryDelayMs) || retryDelayMs < 0) {
    throw new TypeError("retryDelayMs must be a non-negative number");
  }

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const value = await operation();
      return {
        kind: MutationOutcomeKind.SUCCESS,
        attempts: attempt,
        value,
      };
    } catch (error) {
      if (isTransientTabEditError(error)) {
        if (attempt === maxAttempts) {
          return {
            kind: MutationOutcomeKind.TRANSIENT_EXHAUSTED,
            attempts: attempt,
          };
        }
        await sleepFn(retryDelayMs);
        continue;
      }

      const kind = terminalKind(await classifyTerminalError(error));
      return { kind, attempts: attempt };
    }
  }

  return {
    kind: MutationOutcomeKind.FATAL,
    attempts: maxAttempts,
  };
}
