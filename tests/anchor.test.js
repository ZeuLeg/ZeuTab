import { isAnchorTab } from "../src/anchor.js";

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
