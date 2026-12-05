import type { FolderAcl } from "../src/acl";
import { ToolRegistry } from "../src/mcp/registry";
import type { ExactNoteReplacement } from "../src/vault/persist-note";
import type { VaultRegistry } from "../src/vault/registry";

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
    effect,
  };
}
