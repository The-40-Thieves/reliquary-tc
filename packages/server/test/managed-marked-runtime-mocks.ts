// Module replacements for a marked managed-review runtime under test. Kept apart from the fixture
// that boots the runtime: a `vi.mock` factory awaits this file, so it must not import the
// composition root (which imports the modules being replaced).
import type { ServerConfig } from "@the-40-thieves/reliquary-tc-shared";

export const VAULT_ID = "managed";
/** What the ownership check answers, and how often it was asked. Process-lifetime state, like
 *  the native lease it stands for. */
export const owned = { held: true, checks: 0 };

type ConfigModule = typeof import("../src/runtime/managed-review-config");

/**
 * The deployment template is checked for real against the paths it fixes. Only the two
 * directories differ, because a test cannot own /data.
 */
export function templateCheckAtTestPaths(real: ConfigModule): ConfigModule {
  const atDeploymentPaths = (config: ServerConfig): ServerConfig => ({
    ...config,
    cacheDir: "/data/cache",
    vaults: config.vaults.map((vault) => ({ ...vault, path: "/data/vault" })),
  });
  return {
    assertManagedReviewConfig: (config, mode) =>
      real.assertManagedReviewConfig(atDeploymentPaths(config), mode),
  };
}

/**
 * The ownership lease needs the native Linux addon and the deployment's mount layout. What it
 * installs on success is installed here instead, answering from `owned.held`.
 */
export async function ownershipFromTestSwitch() {
  const ownership = await import("../src/vault/managed-write-ownership");
  const { VaultRegistry } = await import("../src/vault/registry");
  let installed = false;
  return {
    acquireManagedReviewOwnership: (config: ServerConfig, mode: string | undefined) => {
      if (!mode || installed) return;
      const { root } = new VaultRegistry(config.vaults).resolve(VAULT_ID);
      ownership.installManagedWriteOwnership(root, () => {
        owned.checks += 1;
        return owned.held;
      });
      installed = true;
    },
  };
}
