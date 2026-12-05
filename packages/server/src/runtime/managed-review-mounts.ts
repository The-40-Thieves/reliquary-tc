const requiredMounts = new Map([
  ["/", "ro"],
  ["/data", "ro"],
  ["/data/vault", "rw"],
  ["/data/cache", "rw"],
  ["/config/reliquary-tc.config.json", "ro"],
]);

/** Check the service's Linux mount namespace against the supported layout.
 * This does not establish host-side volume ownership or writer exclusion. */
export function assertManagedMountLayout(mountInfo: string): void {
  function refuse(): never {
    throw new Error("managed review deployment: incompatible mount layout");
  }
  const seen = new Set<string>();
  for (const line of mountInfo.trim().split("\n")) {
    const separator = line.indexOf(" - ");
    if (separator === -1) refuse();
    const fields = line.slice(0, separator).split(" ");
    const point = fields[4];
    const options = fields[5]?.split(",");
    if (!point || !options) refuse();
    const expected = requiredMounts.get(point);
    if (expected === undefined) {
      if (point.startsWith("/data/")) refuse();
      continue;
    }
    if (seen.has(point) || !options.includes(expected)) refuse();
    seen.add(point);
  }
  if (seen.size !== requiredMounts.size) refuse();
}
