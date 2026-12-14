/* global chrome */

globalThis.__zeutabWorkerLifecycleProbe = "ready";

// Give Chrome an install-time reason to start this MV3 worker, but deliberately
// do not subscribe to tab events. The harness regression uses this to prove that
// creating a temporary tab is not a valid generic service-worker wake mechanism.
chrome.runtime.onInstalled.addListener(() => {});
