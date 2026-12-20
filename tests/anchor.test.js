import { describe, expect, test } from "vitest";
import { isAnchorTab, isCommittedAnchorTab } from "../dist/src/anchor.js";

describe("isAnchorTab", () => {
  test("public New Tab URL counts as anchor", () => {
    expect(isAnchorTab({ url: "chrome://newtab/" })).toBe(true);
  });

  test("internal New Tab URL counts as anchor", () => {
    expect(isAnchorTab({ url: "chrome://new-tab-page/" })).toBe(true);
  });

  test("loading New Tab counts as anchor", () => {
    expect(isAnchorTab({ url: "", pendingUrl: "chrome://newtab/" })).toBe(true);
    expect(
      isAnchorTab({ url: "", pendingUrl: "chrome://new-tab-page/" })
    ).toBe(true);
  });

  test("tab navigating away from New Tab is not an anchor", () => {
    expect(
      isAnchorTab({ url: "chrome://newtab/", pendingUrl: "https://google.com/" })
    ).toBe(false);
    expect(
      isAnchorTab({
        url: "chrome://new-tab-page/",
        pendingUrl: "https://google.com/",
      })
    ).toBe(false);
  });

  test("cancelled navigation back to New Tab counts as anchor again", () => {
    expect(isAnchorTab({ url: "chrome://newtab/", pendingUrl: undefined })).toBe(
      true
    );
  });

  test("regular page is not an anchor", () => {
    expect(isAnchorTab({ url: "https://example.com/" })).toBe(false);
  });
});

describe("user-organized New Tabs", () => {
  test.each([
    { pinned: true, groupId: -1 },
    { pinned: false, groupId: 0 },
    { pinned: false, groupId: 7 },
    { pinned: false, groupId: -1, splitViewId: 0 },
    { pinned: false, groupId: -1, splitViewId: 7 },
  ])("protects committed and loading New Tabs with %j", (organization) => {
    const committed = { url: "chrome://newtab/", ...organization };
    const loading = { pendingUrl: "chrome://newtab/", ...organization };
    expect(isAnchorTab(committed)).toBe(false);
    expect(isCommittedAnchorTab(committed)).toBe(false);
    expect(isAnchorTab(loading)).toBe(false);
  });

  test.each([undefined, -1])("ordinary New Tab with splitViewId=%s remains eligible", (splitViewId) => {
    const tab = { url: "chrome://newtab/", pinned: false, groupId: -1, splitViewId };
    expect(isAnchorTab(tab)).toBe(true);
    expect(isCommittedAnchorTab(tab)).toBe(true);
  });
});
