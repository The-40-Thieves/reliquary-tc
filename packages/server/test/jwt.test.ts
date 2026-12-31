import { customFetch, errors, SignJWT } from "jose";
import { describe, expect, it } from "vitest";
import {
  AuthRejection,
  type AuthRejectionReason,
  classifyJwtFailure,
  createRemoteJwks,
  verifyJwt,
  verifyJwtWithKeySet,
} from "../src/auth/jwt";
import { tokenCheckFailed } from "../src/boards/access";

const secret = "x".repeat(32);
const key = new TextEncoder().encode(secret);

function mint(
  claims: Record<string, unknown>,
  set: (s: SignJWT) => SignJWT = (s) => s,
): Promise<string> {
  return set(new SignJWT(claims).setProtectedHeader({ alg: "HS256" })).sign(key);
}

describe("verifyJwt (H2)", () => {
  it("accepts a normal HS256 token with exp and extracts sub + scopes", async () => {
    const token = await mint({ sub: "alice", scopes: ["read:notes"] }, (s) =>
      s.setExpirationTime("5m"),
    );
    const id = await verifyJwt(token, secret);
    expect(id.caller).toBe("alice");
    expect(id.scopes.has("read:notes")).toBe(true);
  });

  it("rejects a token with no exp claim (would otherwise never expire)", async () => {
    const token = await mint({ sub: "alice" }); // no setExpirationTime -> no exp
    await expect(verifyJwt(token, secret)).rejects.toThrow();
  });

  it("rejects an already-expired token", async () => {
    const token = await mint({ sub: "alice" }, (s) => s.setExpirationTime("-1s"));
    await expect(verifyJwt(token, secret)).rejects.toThrow();
  });

  it("enforces maxAgeSeconds against iat, but only when iat is present", async () => {
    const oldIat = Math.floor(Date.now() / 1000) - 3600; // issued 1h ago
    const token = await mint({ sub: "alice" }, (s) =>
      s.setIssuedAt(oldIat).setExpirationTime("10h"),
    );
    await expect(verifyJwt(token, secret, { maxAgeSeconds: 60 })).rejects.toThrow();
    // the same token is accepted without a max-age cap
    const id = await verifyJwt(token, secret);
    expect(id.caller).toBe("alice");
  });

  it("accepts an exp-only token (no iat) even when maxAgeSeconds is set", async () => {
    // The max-age cap keys off iat; an exp-only token can't be aged out, so it must
    // still verify. Locks in the "existing exp-only tokens keep working" contract
    // and guards against a regression that fires the guard on a missing iat.
    const token = await mint({ sub: "alice" }, (s) => s.setExpirationTime("10h"));
    const id = await verifyJwt(token, secret, { maxAgeSeconds: 60 });
    expect(id.caller).toBe("alice");
  });

  it("rejects an empty secret instead of verifying a token against it", async () => {
    // An empty configured secret must never authenticate anyone — fail closed rather
    // than letting jose verify against a zero-length key.
    const token = await mint({ sub: "alice" }, (s) => s.setExpirationTime("5m"));
    await expect(verifyJwt(token, "")).rejects.toThrow(/empty secret/i);
  });
});

describe("verifyJwt expiresAt", () => {
  const now = Math.floor(Date.now() / 1000);
  const expiry = async (iat: number | undefined, maxAgeSeconds?: number) => {
    const token = await mint({ sub: "alice" }, (s) =>
      (iat === undefined ? s : s.setIssuedAt(iat)).setExpirationTime(now + 600),
    );
    return (await verifyJwt(token, secret, { maxAgeSeconds })).expiresAt;
  };

  it("is the token's exp", async () => {
    expect(await expiry(now)).toBe(now + 600);
    expect(await expiry(now, 3600)).toBe(now + 600);
    // Without iat the age cap does not apply.
    expect(await expiry(undefined, 60)).toBe(now + 600);
  });

  it("is the first second the age cap refuses the token, when that comes before exp", async () => {
    expect(await expiry(now - 10, 60)).toBe(now - 10 + 60 + 1);
  });
});

describe("verifyJwt audience/issuer binding (THE-456)", () => {
  const AUD = "https://mcp.example.com/mcp";
  const ISS = "https://auth.example.com";

  it("accepts a token whose aud/iss match the configured values", async () => {
    const token = await mint({ sub: "alice" }, (s) =>
      s.setAudience(AUD).setIssuer(ISS).setExpirationTime("5m"),
    );
    const id = await verifyJwt(token, secret, { audience: AUD, issuer: ISS });
    expect(id.caller).toBe("alice");
  });

  it("rejects a token minted for a different audience (confused-deputy / passthrough)", async () => {
    const token = await mint({ sub: "alice" }, (s) =>
      s.setAudience("https://other-service.example.com").setExpirationTime("5m"),
    );
    await expect(verifyJwt(token, secret, { audience: AUD })).rejects.toThrow();
  });

  it("rejects a token with no aud claim when an audience is required", async () => {
    const token = await mint({ sub: "alice" }, (s) => s.setExpirationTime("5m"));
    await expect(verifyJwt(token, secret, { audience: AUD })).rejects.toThrow();
  });

  it("rejects a token from the wrong issuer", async () => {
    const token = await mint({ sub: "alice" }, (s) =>
      s.setIssuer("https://evil.example.com").setExpirationTime("5m"),
    );
    await expect(verifyJwt(token, secret, { issuer: ISS })).rejects.toThrow();
  });

  it("does not check aud/iss when unset — local self-issued tokens keep working", async () => {
    const token = await mint({ sub: "alice" }, (s) => s.setExpirationTime("5m"));
    const id = await verifyJwt(token, secret); // no audience/issuer configured
    expect(id.caller).toBe("alice");
  });
});

// THE-647 item 2: this module extracts the RAW `persona` claim only — resolving it against the
// server's `personas` config (and failing closed on an unrecognised name) is auth/persona.ts's
// job, one layer up, since this module has no config to resolve against.
describe("verifyJwt persona claim (THE-647 item 2)", () => {
  it("extracts a string persona claim", async () => {
    const token = await mint({ sub: "alice", persona: "researcher" }, (s) =>
      s.setExpirationTime("5m"),
    );
    const id = await verifyJwt(token, secret);
    expect(id.persona).toBe("researcher");
  });

  it("is undefined when the token carries no persona claim", async () => {
    const token = await mint({ sub: "alice" }, (s) => s.setExpirationTime("5m"));
    const id = await verifyJwt(token, secret);
    expect(id.persona).toBeUndefined();
  });

  it("ignores a non-string persona claim rather than propagating a malformed value", async () => {
    const token = await mint({ sub: "alice", persona: 42 }, (s) => s.setExpirationTime("5m"));
    const id = await verifyJwt(token, secret);
    expect(id.persona).toBeUndefined();
  });
});

describe("a failed check and a bad token", () => {
  it.each([
    ["did not arrive in time", new errors.JWKSTimeout()],
    ["is no key set", new errors.JWKSInvalid("JSON Web Key Set malformed")],
    ["was not answered with 200 and JSON", new errors.JOSEError("Expected 200 OK")],
  ])("a remote key set that %s is idp_unavailable", (_what, err) => {
    const rejection = classifyJwtFailure(err, "t");
    expect(rejection.reason).toBe("idp_unavailable");
    expect(tokenCheckFailed(rejection)).toBe(true);
  });

  it.each([
    ["another status", async () => new Response("no", { status: 500 })],
    ["no JSON", async () => new Response("no")],
    ["no keys", async () => Response.json({ keys: "none" })],
  ])("jose's own reading of a key set with %s is idp_unavailable", async (_what, answer) => {
    const set = createRemoteJwks("https://as.test/jwks", { [customFetch]: answer });
    const token = await mint({ sub: "alice" }, (s) => s.setExpirationTime("5m"));
    const verdict = verifyJwtWithKeySet(token, set, { algorithms: ["HS256"] });
    await expect(verdict).rejects.toMatchObject({ reason: "idp_unavailable" });
  });

  it.each<[AuthRejectionReason, boolean]>([
    ["idp_unavailable", true],
    ["registry_lost", true],
    ["misconfigured", true],
    ["token_expired", false],
    ["bad_signature", false],
    ["audience_mismatch", false],
    ["unknown_key", false],
    ["key_retired", false],
    ["token_revoked", false],
    ["malformed", false],
  ])("%s: the check failed is %s", (reason, failed) => {
    expect(tokenCheckFailed(new AuthRejection(reason))).toBe(failed);
  });

  it("tells jose's errors about the token from anything else that broke", () => {
    const about = classifyJwtFailure(new errors.JWSInvalid("no JWS"), "t");
    const broke = classifyJwtFailure(new Error("disk I/O error"), "t");
    expect([about.reason, broke.reason]).toEqual(["malformed", "malformed"]);
    expect([about, broke].map(tokenCheckFailed)).toEqual([false, true]);
    expect(tokenCheckFailed(new TypeError("no function"))).toBe(true);
  });
});
