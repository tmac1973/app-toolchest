import { describe, expect, it } from "vitest";
import { isValidAppName } from "./app-name.js";

describe("isValidAppName", () => {
  it.each(["abc", "my-game", "notes2", "a1b", "a".repeat(32)])("accepts %s", (name) => {
    expect(isValidAppName(name)).toBe(true);
  });

  it.each([
    ["too short", "ab"],
    ["too long", "a".repeat(33)],
    ["uppercase", "MyGame"],
    ["starts with digit", "1game"],
    ["starts with dash", "-game"],
    ["trailing dash", "game-"],
    ["underscore", "my_game"],
    ["dot", "my.game"],
    ["empty", ""],
    ["reserved toolchest", "toolchest"],
    ["reserved localhost", "localhost"],
    ["reserved www", "www"],
    ["reserved api", "api"],
    ["preview suffix", "foo-preview"],
  ])("rejects %s", (_label, name) => {
    expect(isValidAppName(name)).toBe(false);
  });
});
