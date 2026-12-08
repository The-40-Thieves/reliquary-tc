import { err } from "@the-40-thieves/reliquary-tc-shared";

let current: { root: string; check: () => boolean } | undefined;
let observer: ((paths: readonly string[] | undefined) => void) | undefined;

/** One managed review lifecycle observes resolved mutation targets, never contents. */
export function observeManagedWrites(
  root: string,
  listener: NonNullable<typeof observer>,
): () => void {
  if (!hasManagedReviewOwnership(root) || observer)
    throw new Error("managed write observation unavailable");
  observer = listener;
  return () => {
    if (observer === listener) observer = undefined;
  };
}

/** Before a commit attempt. Undefined targets conservatively invalidate all reviews. */
export function notifyManagedWrite(paths: readonly string[] | undefined): void {
  observer?.(paths);
}

/** Installed only by the managed service, before storage initialization.
 * Like the native lease, this is process-lifetime state. */
export function installManagedWriteOwnership(root: string, check: () => boolean): void {
  if (current) throw new Error("managed write ownership already installed");
  current = { root, check };
}

/** Positive evidence for the configured canonical review root only. */
export function hasManagedReviewOwnership(root: string): boolean {
  try {
    return current !== undefined && current.root === root && current.check();
  } catch {
    return false;
  }
}

/** Refuses once a marked runtime has lost ownership; a no-op where none was installed. Called
 * before each vault write, and first in the handler of a mutating tool that never reaches one (it
 * writes only the cache, or acts on the host): such a runtime runs no mutating tool at all. */
export function requireManagedWriteOwnership(): void {
  if (current && !hasManagedReviewOwnership(current.root))
    throw err.internalError("managed write ownership unavailable");
}
