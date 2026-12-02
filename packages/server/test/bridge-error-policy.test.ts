import { describe, expect, it } from "vitest";
import { companionError } from "../src/bridge/diagnostics";

describe("companion error diagnostics", () => {
  it("retains the recognized code and local diagnostic context", () => {
    const error = companionError("dql_error", 400, "dataview").toJSON();
    expect(error.code).toBe("dql_error");
    expect(error.message).toBe("companion could not evaluate the Dataview query");
    expect(error.details).toMatchObject({ plugin: "dataview", http_status: 400 });
  });

  it("normalizes unfamiliar remote codes to a fixed diagnostic", () => {
    const label = "sample-remote-label";
    const error = companionError(label, 502, "quickadd").toJSON();
    expect(error.code).toBe("plugin_unreachable");
    expect(error.details).toMatchObject({ bridge_code: "unknown", http_status: 502 });
    expect(JSON.stringify(error)).not.toContain(label);
  });
});
