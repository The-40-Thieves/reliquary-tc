import type { ServerConfig, VaultMemoryDefenseConfig } from "@the-40-thieves/reliquary-tc-shared";
import type { ToolRegistry } from "../mcp/registry";
import type { CurrentVaultPolicy } from "../tools/m1/notes/write-plan";
import { MEMORY_DEFENSE_OFF } from "../util/memory-defense";
import { pathCaseFolding } from "../vault/case-sensitivity";
import { withFolderPins } from "../vault/folder-links";
import { hasManagedReviewOwnership } from "../vault/managed-write-ownership";
import { normalizeVaultPath, resolveVaultPathChecked } from "../vault/paths";
import type { VaultRegistry } from "../vault/registry";
import { managedReviewKeysOn } from "./managed-review-enabled";

function compiledPolicyOf(config: ServerConfig): string {
  const vault = config.vaults[0];
  return JSON.stringify([
    config.acl,
    config.toolVisibility,
    config.writes.requireCas,
    config.managedReview.enabled,
    vault?.managedReview?.enabled === true,
    vault?.id,
    vault?.path,
    vault?.kind,
    vault?.acl,
    vault?.caseSensitive,
    vault?.wiki?.folder,
    vault?.wiki?.rawFolder,
  ]);
}

type ResolvedVault = ReturnType<VaultRegistry["resolve"]>;

function refusesVault(vault: ResolvedVault, rel: string): boolean {
  return (
    !vault.rootCanonical ||
    vault.kind !== "private" ||
    vault.caseInsensitive !== false ||
    !hasManagedReviewOwnership(vault.root) ||
    normalizeVaultPath(rel) !== rel ||
    !/\.md$/i.test(rel)
  );
}

/** Private inspection of the same sources used by ordinary dispatch. No
 * root fallback, new ACL, tool invocation or permission to write. */
export function createManagedReviewPolicyResolver(deps: {
  config: ServerConfig;
  registry: ToolRegistry;
  vaultRegistry: VaultRegistry;
  memoryDefenseForM1: (vaultId: string) => VaultMemoryDefenseConfig;
  active: () => boolean;
}): CurrentVaultPolicy {
  const { config, registry, vaultRegistry, memoryDefenseForM1, active } = deps;
  const compiledPolicy = compiledPolicyOf(config);
  const requireCas = config.writes.requireCas;
  return (vaultId, rel) => {
    try {
      const configured = config.vaults[0];
      if (
        !active() ||
        !managedReviewKeysOn(config, vaultId) ||
        config.vaults.length !== 1 ||
        configured?.id !== vaultId ||
        vaultRegistry.list().length !== 1 ||
        compiledPolicyOf(config) !== compiledPolicy
      )
        return undefined;
      const vault = vaultRegistry.resolve(vaultId);
      if (refusesVault(vault, rel)) return undefined;
      // The first release has no proof for pinned folder aliases. Decline them
      // rather than running a background check under a different path frame.
      const resolved = withFolderPins(vaultRegistry.folderPins, () =>
        resolveVaultPathChecked(vault.root, rel),
      );
      if (
        resolved.aclRel !== rel ||
        vaultRegistry.folderPins.forAcl(resolved.abs).kind !== "none" ||
        pathCaseFolding(vault.root, rel) !== false
      )
        return undefined;
      const acl = registry.aclFor(vaultId);
      if (!acl || acl.readOnly) return undefined;
      const memoryDefense = memoryDefenseForM1(vaultId);
      const configuredDefense = configured.memoryDefense ?? MEMORY_DEFENSE_OFF;
      if (
        memoryDefense.mode !== configuredDefense.mode ||
        memoryDefense.pii !== configuredDefense.pii
      )
        return undefined;
      return {
        root: vault.root,
        kind: vault.kind,
        acl,
        registry,
        personas: config.personas,
        auth: config.auth,
        writePolicy: { requireCas, memoryDefense: { ...memoryDefense } },
      };
    } catch {
      return undefined;
    }
  };
}
