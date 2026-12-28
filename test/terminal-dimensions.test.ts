import { describe, it, expect } from "vitest";
import {
  MAX_TERMINAL_DIMENSION,
  isValidTerminalDimension,
  isValidTerminalSize,
} from "@/lib/terminal-dimensions";

describe("terminal-dimensions shared validator/bound", () => {
  it("pins MAX_TERMINAL_DIMENSION at 1000", () => {
    expect(MAX_TERMINAL_DIMENSION).toBe(1000);
  });

  it("accepts only positive integers from 1 through 1000", () => {
    for (const n of [1, 80, 24, 999, 1000]) {
      expect(isValidTerminalDimension(n)).toBe(true);
    }
    expect(isValidTerminalSize(1000, 1)).toBe(true);
    expect(isValidTerminalSize(1, 1000)).toBe(true);
  });

  it("rejects 0, negatives, >1000, Infinity, NaN, floats, strings, null and undefined", () => {
    for (const bad of [
      0,
      -1,
      -100,
      1001,
      5000,
      Number.MAX_SAFE_INTEGER,
      Infinity,
      -Infinity,
      NaN,
      80.5,
      "80",
      "",
      null,
      undefined,
      true,
      {},
      [],
    ]) {
      expect(isValidTerminalDimension(bad)).toBe(false);
      expect(isValidTerminalSize(bad, 24)).toBe(false);
      expect(isValidTerminalSize(80, bad)).toBe(false);
    }
  });
});
