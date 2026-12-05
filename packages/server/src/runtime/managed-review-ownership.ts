import { readFileSync, realpathSync, statSync } from "node:fs";
import type { ServerConfig } from "@the-40-thieves/reliquary-tc-shared";
import { installManagedWriteOwnership } from "../vault/managed-write-ownership";
import { nativeIo } from "../vault/native-io";
import { assertManagedMountLayout } from "./managed-review-mounts";

function directoryIdentity(path: string) {
  const stat = statSync(path, { bigint: true });
  if (!stat.isDirectory() || realpathSync(path) !== path) {
    throw new Error("invalid managed mounts");
  }
  return { dev: stat.dev, ino: stat.ino };
}

function sameIdentity(a: ReturnType<typeof directoryIdentity>, b: typeof a): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/** Capture directory identities separately from the native lease check. */
export function captureManagedDirectoryIdentity(
  vault: string,
  cache: string,
  leaseMatches: (path: string) => boolean,
): () => boolean {
  const v = directoryIdentity(vault);
  const c = directoryIdentity(cache);
  if (sameIdentity(v, c)) throw new Error("invalid managed mounts");
  return () => {
    try {
      return (
        sameIdentity(v, directoryIdentity(vault)) &&
        sameIdentity(c, directoryIdentity(cache)) &&
        leaseMatches(vault)
      );
    } catch {
      return false;
    }
  };
}

/** Acquire before stores or listeners, and retain until process exit. The trusted
 * deployment must separately exclude all non-participating writers. */
export function acquireManagedReviewOwnership(
  config: ServerConfig,
  mode: string | undefined,
): void {
  if (!mode) return;
  if (
    process.platform !== "linux" ||
    !nativeIo?.holdManagedVaultLease ||
    !nativeIo.managedVaultLeaseMatches
  ) {
    throw new Error("managed review deployment: native Linux ownership lease required");
  }
  let mountInfo: string;
  try {
    mountInfo = readFileSync("/proc/self/mountinfo", "utf8");
  } catch {
    throw new Error("managed review deployment: mount layout unavailable");
  }
  assertManagedMountLayout(mountInfo);
  try {
    const vault = config.vaults[0]?.path;
    const cache = config.cacheDir;
    if (!vault) throw new Error("invalid managed mounts");
    const native = nativeIo;
    const current = captureManagedDirectoryIdentity(vault, cache, (path) =>
      native.managedVaultLeaseMatches?.(path) ?? false,
    );
    nativeIo.holdManagedVaultLease(vault);
    if (!current()) throw new Error("invalid managed mounts");
    installManagedWriteOwnership(vault, () => {
      try {
        assertManagedMountLayout(readFileSync("/proc/self/mountinfo", "utf8"));
        return current();
      } catch {
        return false;
      }
    });
  } catch {
    throw new Error("managed review deployment: ownership lease unavailable");
  }
}
