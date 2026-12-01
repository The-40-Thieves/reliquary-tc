import { describe, expect, it } from "vitest";
import { fetchImportJson, ReadwiseImportBudget } from "../src/capture/import-http";

describe("import response limits", () => {
  it("returns parsed JSON and its byte count within the configured budget", async () => {
    const body = '{"ok":true}';
    const result = await fetchImportJson({
      url: "https://example.invalid/import",
      fetchFn: async () => new Response(body),
      maxBytes: body.length,
      httpError: (status) => new Error(String(status)),
    });
    expect(result).toEqual({ body: { ok: true }, bytes: body.length });
  });

  it("accounts for successive pages and accepts a final page at the budget", () => {
    const budget = new ReadwiseImportBudget({ maxBytes: 10, maxPages: 2, maxRecords: 4 });
    budget.acceptPage(5, 2, "next");
    expect(budget.nextRequest().maxBytes).toBe(5);
    budget.acceptPage(5, 2, null);
  });

  it.each([
    { limits: { maxBytes: 10, maxPages: 1, maxRecords: 4 }, message: "page limit" },
    { limits: { maxBytes: 10, maxPages: 2, maxRecords: 2 }, message: "record limit" },
    { limits: { maxBytes: 5, maxPages: 2, maxRecords: 4 }, message: "byte budget" },
  ])("stops pagination when the budget is used: $message", ({ limits, message }) => {
    const budget = new ReadwiseImportBudget(limits);
    expect(() => budget.acceptPage(5, 2, "next")).toThrow(message);
  });

  it("refuses a cursor already accounted for", () => {
    const budget = new ReadwiseImportBudget();
    budget.acceptPage(5, 2, "next");
    expect(() => budget.acceptPage(5, 2, "next")).toThrow("repeated cursor");
  });
});
