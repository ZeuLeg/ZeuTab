// The consent page is a document, not a worker.
export const consentButton = document.createElement("button");
// @ts-expect-error worker-only globals do not belong in a document project
export type InvalidWorkerGlobal = ServiceWorkerGlobalScope;
