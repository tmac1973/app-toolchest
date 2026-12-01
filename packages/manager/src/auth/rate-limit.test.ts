import { expect, it } from "vitest";
import { FailureLimiter } from "./rate-limit.js";

it("blocks after 5 failures in a minute and recovers", () => {
  const l = new FailureLimiter(5, 60_000);
  for (let i = 0; i < 5; i++) l.recordFailure("1.2.3.4", 1000 + i);
  expect(l.isBlocked("1.2.3.4", 2000)).toBe(true);
  expect(l.isBlocked("5.6.7.8", 2000)).toBe(false);
  expect(l.isBlocked("1.2.3.4", 1000 + 60_001)).toBe(false);
  l.recordFailure("9.9.9.9", 0);
  l.reset("9.9.9.9");
  expect(l.isBlocked("9.9.9.9", 0)).toBe(false);
});
