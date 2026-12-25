export const CONSENT_KEY = "consentVersion";
export const CONSENT_VERSION = 1;
export const ONBOARDING_KEY = "onboardingShown";

export function hasConsent(value: unknown): boolean {
  return value === CONSENT_VERSION;
}

interface Activation<R> {
  runtime: R;
  stop(): Promise<void>;
}

interface ConsentOptions<R> {
  load(): Promise<unknown>;
  start(isActive: () => boolean): Activation<R>;
  clearSession(): Promise<void>;
  onError(): void;
  onState?(active: boolean): void;
}

/**
 * Fail closed on missing/invalid consent or storage failure. The generation
 * invalidates stale asynchronous work before any later activation can start.
 */
export function createConsentGate<R>({ load, start, clearSession, onError, onState }: ConsentOptions<R>) {
  let revision = 0;
  let enabled: boolean | undefined;
  let active: Activation<R> | undefined;
  let pending: Promise<void> | undefined;
  let cleanup = Promise.resolve();

  function apply(value: unknown): Promise<void> {
    const requested = hasConsent(value);
    if (enabled === requested) return Promise.resolve();
    enabled = requested;
    const generation = revision;
    if (!requested) {
      const retired = active;
      active = undefined;
      onState?.(false);
      // Invalidate immediately, then drain outstanding session writes before
      // clearing hints. A subsequent activation waits for this cleanup.
      const stopped = retired?.stop() ?? Promise.resolve();
      cleanup = cleanup.then(() => stopped).then(clearSession).catch(onError);
      return cleanup;
    }
    return cleanup.then(() => {
      if (generation !== revision || enabled !== true) return;
      active = start(() => generation === revision && enabled === true);
      onState?.(true);
    }).catch(() => {
      if (generation === revision) onState?.(false);
      onError();
    });
  }

  function initialize() {
    const generation = revision;
    pending = load().then(
      (value) => generation === revision ? apply(value) : undefined,
      () => {
        onError();
        return generation === revision ? apply(undefined) : undefined;
      }
    );
    return pending;
  }

  function change(value: unknown) {
    if (enabled === hasConsent(value)) return;
    revision++;
    pending = apply(value);
  }

  function route(operation: (runtime: R) => void) {
    if (active) {
      operation(active.runtime);
      return;
    }
    if (enabled === false || !pending) return;
    const generation = revision;
    void pending.then(() => {
      if (generation === revision && active) operation(active.runtime);
    }).catch(onError);
  }

  return Object.freeze({ initialize, change, route });
}
