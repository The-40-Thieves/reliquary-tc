import { ServerConfigSchema } from "@the-40-thieves/reliquary-tc-shared";
import { expect } from "vitest";
import { FolderAcl } from "../src/acl";
import { claimOperator, createSession, lookupSession } from "../src/auth/as-operator-store";
import {
  parseRegistrationBody,
  registrationOptions,
  relyingPartyOf,
  verifyRegistration,
} from "../src/auth/as-passkey";
import { addCredential } from "../src/auth/as-passkey-store";
import { provisionOauthDb } from "../src/db/provision";
import type { Database } from "../src/db/types";
import { ToolRegistry } from "../src/mcp/registry";
import { createHttpApp } from "../src/transports/http";
import type { ExactNoteReplacement } from "../src/vault/persist-note";
import type { VaultRegistry } from "../src/vault/registry";
import { VirtualAuthenticator } from "./webauthn-authenticator";

type ReviewBrowserOptions = Parameters<typeof createHttpApp>[0]["privateReviewBrowser"];

// The HTTP composition the review pages run in: the authorization server at `origin`, its operator
// sessions in `oauthDb`, and the private review browser when one is given.
export function reviewHttpApp(
  cache: Database,
  oauthDb: Database,
  origin: string,
  privateReviewBrowser?: ReviewBrowserOptions,
) {
  return createHttpApp({
    name: "review-fixture",
    version: "test",
    registry: new ToolRegistry({ rootResolver: () => undefined }),
    auth: ServerConfigSchema.shape.auth.parse({
      mode: "jwt",
      requireJti: true,
      resource: `${origin}/mcp`,
      as: { enabled: true, issuer: origin },
    }),
    db: cache,
    oauthDb,
    vaultId: "main",
    acl: new FolderAcl({ readOnly: false, defaultScopes: [], rules: [] }),
    ...(privateReviewBrowser ? { privateReviewBrowser } : {}),
  });
}

export function managedReviewRegistryFixture(vaults: VaultRegistry, acl: () => FolderAcl) {
  return new ToolRegistry({
    aclResolver: acl,
    rootResolver: (id) => vaults.resolve(id).root,
  });
}

export function preparedReviewFixture(
  effect: ExactNoteReplacement,
  operatorSub: string,
  designationId = "designation",
) {
  const caller = {
    callerSub: "requester",
    clientId: "agent",
    grantId: "grant",
    vault: effect.vaultId,
    resource: "https://example.invalid/mcp",
  };
  return {
    caller,
    currentCaller: () => caller,
    reviewerIsCurrent: () => true,
    designationId,
    operatorSub,
    operationFingerprint: "0".repeat(64),
    policyRedactions: 0,
    effect,
  };
}

/** An operator with a current session and one enrolled passkey, on a freshly provisioned database. */
export async function enrolledReviewerFixture(db: Database, now: number) {
  provisionOauthDb(db);
  const user = claimOperator(db, { username: "operator", passwordHash: "fixture", now });
  if (!user.ok) throw new Error("fixture account unavailable");
  const sessionId = createSession(db, user.sub, now);
  const session = lookupSession(db, sessionId, now);
  if (!session) throw new Error("fixture session unavailable");
  const rp = relyingPartyOf("https://example.invalid");
  const authenticator = new VirtualAuthenticator(rp.origin, rp.rpID);
  const enrollment = await registrationOptions(rp, { sub: user.sub, username: "operator" }, []);
  const body = parseRegistrationBody(authenticator.register(enrollment));
  if (!body) throw new Error("fixture enrollment unavailable");
  const credential = await verifyRegistration(rp, body, enrollment.challenge);
  expect(addCredential(db, { ...credential, sub: user.sub, createdAt: now, session })).toEqual({
    ok: true,
  });
  return { user, sessionId, session, rp, authenticator, credential };
}

/** Well-formed decision page tokens for rendering tests. They authorize nothing. */
export const DECISION_BINDING = {
  reviewId: "00000000-0000-4000-8000-000000000000",
  approve: { options: "a".repeat(43), finish: "b".repeat(43) },
  decline: { options: "c".repeat(43), finish: "d".repeat(43) },
};
