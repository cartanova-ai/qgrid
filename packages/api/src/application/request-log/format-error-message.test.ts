import { describe, expect, it } from "vitest";

import { formatErrorMessage } from "./format-error-message";

describe("formatErrorMessage", () => {
  it("preserves non-empty Error messages and strings", () => {
    expect(formatErrorMessage(new Error("provider failed"))).toBe("provider failed");
    expect(formatErrorMessage("upstream 502")).toBe("upstream 502");
  });

  it("formats AggregateError with empty message using unique sub-error messages", () => {
    const err = new AggregateError(
      [
        new Error("connect ECONNREFUSED 127.0.0.1:443"),
        new Error("connect ECONNREFUSED ::1:443"),
        new Error("connect ECONNREFUSED 127.0.0.1:443"),
      ],
      "",
    );

    expect(formatErrorMessage(err)).toBe(
      "AggregateError: connect ECONNREFUSED 127.0.0.1:443; connect ECONNREFUSED ::1:443",
    );
  });

  it("combines AggregateError message with sub-errors when both are present", () => {
    const err = new AggregateError(
      [new Error("socket closed"), new TypeError("")],
      "All attempts failed",
    );

    expect(formatErrorMessage(err)).toBe("All attempts failed (socket closed; TypeError)");
  });

  it("falls back to cause, code, or name when Error message is blank", () => {
    expect(formatErrorMessage(new AggregateError([], "", { cause: new Error("timeout") }))).toBe(
      "AggregateError: timeout",
    );
    expect(formatErrorMessage(new AggregateError([], ""))).toBe("AggregateError");
    expect(formatErrorMessage(new Error("", { cause: new Error("socket hang up") }))).toBe(
      "Error: socket hang up",
    );
    expect(formatErrorMessage(Object.assign(new Error(""), { code: "ECONNRESET" }))).toBe(
      "Error: ECONNRESET",
    );
    expect(formatErrorMessage(new TypeError("   "))).toBe("TypeError");
  });

  it("handles cyclic error references without recursing infinitely", () => {
    const err = new AggregateError([], "");
    err.errors.push(err);

    expect(formatErrorMessage(err)).toBe("AggregateError: AggregateError");
  });

  it("never returns an empty string for blank strings or nullish values", () => {
    expect(formatErrorMessage("")).toBe("Unknown error");
    expect(formatErrorMessage("   ")).toBe("Unknown error");
    expect(formatErrorMessage(null)).toBe("Unknown error");
    expect(formatErrorMessage(undefined)).toBe("Unknown error");
    expect(formatErrorMessage(42)).toBe("42");
  });
});
