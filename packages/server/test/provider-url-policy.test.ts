import {
  EmbeddingsConfigSchema,
  ReliquaryTcError,
  RerankerConfigSchema,
} from "@the-40-thieves/reliquary-tc-shared";
import { describe, expect, it } from "vitest";
import { ProviderBaseUrlSchema } from "../../shared/src/config/provider-url.schema";
import { postJson } from "../src/embeddings/http";
import { PlainHttpRefusedError } from "../src/gateway/plain-http";
import { ProviderBodyTooLargeError } from "../src/gateway/read-body";

describe("provider endpoint configuration", () => {
  it.each(["https://example.invalid/v1", "http://localhost:8080", "http://[::1]:8000/v2"])(
    "accepts an ordinary HTTP endpoint prefix: %s",
    (url) => expect(ProviderBaseUrlSchema.safeParse(url).success).toBe(true),
  );

  it.each([
    "https://sample:placeholder@example.invalid/v1",
    "https://example.invalid/v1?option=value",
    "https://example.invalid/v1#section",
    "file:///example",
    "not a URL",
  ])("refuses a non-prefix URL: %s", (url) => {
    expect(ProviderBaseUrlSchema.safeParse(url).success).toBe(false);
  });

  it.each([
    ["https://example.invalid/v1", true],
    ["https://example.invalid/v1?option=value", false],
    ["https://sample:placeholder@example.invalid/v1", false],
  ] as const)(
    "applies the same prefix policy in every provider configuration slot",
    (baseUrl, expected) => {
      const ordinary = { baseUrl: "https://example.invalid/v1" };
      expect(EmbeddingsConfigSchema.safeParse({ baseUrl }).success).toBe(expected);
      expect(
        RerankerConfigSchema.safeParse({ provider: "cohere-compatible", baseUrl }).success,
      ).toBe(expected);
      expect(
        EmbeddingsConfigSchema.safeParse({ modelTier: { dense: { baseUrl }, full: ordinary } })
          .success,
      ).toBe(expected);
      expect(
        EmbeddingsConfigSchema.safeParse({ modelTier: { dense: ordinary, full: { baseUrl } } })
          .success,
      ).toBe(expected);
    },
  );
});

describe("provider error diagnostics", () => {
  const url = "https://example.invalid/provider/prefix";
  const cases: Array<[string, typeof fetch, string]> = [
    [
      "network",
      async () => {
        throw new Error("network unavailable");
      },
      "embedding_provider_error",
    ],
    [
      "timeout",
      async () => {
        throw new DOMException("timed out", "AbortError");
      },
      "operation_timeout",
    ],
    [
      "response size limit",
      async () => {
        throw new ProviderBodyTooLargeError(1024);
      },
      "embedding_provider_error",
    ],
    [
      "transport policy refusal",
      async () => {
        throw new PlainHttpRefusedError("configured host refused");
      },
      "embedding_provider_error",
    ],
    ["HTTP", async () => new Response(null, { status: 503 }), "embedding_provider_error"],
    ["malformed JSON", async () => new Response("not JSON"), "embedding_provider_error"],
  ];

  it.each(cases)("omits endpoint URLs from %s errors", async (_name, fetchFn, code) => {
    const error = await postJson({
      url,
      body: {},
      provider: "test",
      credentialSlot: "embeddings",
      fetchFn,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ReliquaryTcError);
    expect(error).toMatchObject({ code, details: { provider: "test" } });
    expect(JSON.stringify((error as ReliquaryTcError).toJSON())).not.toContain(url);
    expect((error as ReliquaryTcError).details).not.toHaveProperty("url");
  });
});
