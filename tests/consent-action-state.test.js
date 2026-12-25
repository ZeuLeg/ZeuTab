import { expect, test, vi } from "vitest";
import { createConsentGate, CONSENT_VERSION } from "../dist/src/consent.js";
import { createDeferred } from "./support/deterministic-operations.js";

test("action status changes only when consent activation actually starts and immediately on revocation", async () => {
  const onState = vi.fn();
  const first = createDeferred();
  const gate = createConsentGate({
    load: () => first.promise,
    start: () => ({ runtime: {}, stop: async () => {} }),
    clearSession: async () => {},
    onError: vi.fn(),
    onState,
  });
  const init = gate.initialize();
  expect(onState).not.toHaveBeenCalled();
  first.resolve(CONSENT_VERSION);
  await init;
  expect(onState.mock.calls).toEqual([[true]]);
  gate.change(undefined);
  expect(onState.mock.calls).toEqual([[true], [false]]);
});

test("failed consent read reports action disabled", async () => {
  const onState = vi.fn();
  const gate = createConsentGate({
    load: async () => { throw Error("failed"); },
    start: vi.fn(),
    clearSession: async () => {},
    onError: vi.fn(),
    onState,
  });
  await gate.initialize();
  expect(onState).toHaveBeenCalledWith(false);
});

test("activation startup errors report action disabled rather than an active state", async () => {
  const onState = vi.fn();
  const gate = createConsentGate({
    load: async () => CONSENT_VERSION,
    start: () => { throw Error("startup failed"); },
    clearSession: async () => {},
    onError: vi.fn(),
    onState,
  });
  await gate.initialize();
  expect(onState.mock.calls).toEqual([[false]]);
});
