export const CHROME_NEWTAB_URL = "chrome://newtab/";
export const CHROME_NEWTAB_INTERNAL_URL = "chrome://new-tab-page/";
export const NORMAL_WINDOW_TYPE = "normal";

// Number.isInteger is a runtime validation, but its library signature does not
// narrow optional/unknown values. Keep the exact validation as a type guard.
export function isInteger(value: unknown): value is number {
  return Number.isInteger(value);
}
