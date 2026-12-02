import { describe, expect, it } from "vitest";
import { bearer } from "../src/transports/http-auth";

describe("HTTP bearer header parsing", () => {
  it("accepts a single nonempty token after the scheme", () => {
    expect(bearer("Bearer fixture.token")).toBe("fixture.token");
    expect(bearer("bEaReR  fixture.token")).toBe("fixture.token");
  });

  it("rejects missing, empty and multi-token credentials", () => {
    for (const header of [undefined, "Basic fixture", "Bearer", "Bearer  ", "Bearer one two"]) {
      expect(bearer(header)).toBeNull();
    }
  });
});
