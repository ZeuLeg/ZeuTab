import type { ReconcileTabSnapshot } from "../../src/reconcile-plan.js";

// The worker must not accidentally acquire DOM globals through the UI entry.
// @ts-expect-error document is not available in a service worker
export const invalidDocument = document;
// @ts-expect-error window is not available in a service worker
export const invalidWindow = window;
export type WorkerGlobal = ServiceWorkerGlobalScope;

// Strictness must remain effective even when runtime code evolves.
declare const tabs: ReconcileTabSnapshot[];
// @ts-expect-error arbitrary indexes may be absent
export const unsafeTab: ReconcileTabSnapshot = tabs[0];
// @ts-expect-error an optional boolean is not an explicit undefined value
export const invalidOptional: ReconcileTabSnapshot = { id: 1, index: 0, isAnchor: true, removable: undefined };
declare const values: Record<string, string>;
// @ts-expect-error index-signature keys require explicit indexed access
export const unsafeProperty = values.unknownKey;
