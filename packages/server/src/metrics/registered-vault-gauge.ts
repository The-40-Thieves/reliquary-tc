/** A registry-wide gauge is only part of the unbound operator's metrics view. */
export function registeredVaultGauge(vaultBound: boolean | undefined, count: () => number) {
  if (vaultBound === true) return [];
  return [
    {
      name: "reliquary_tc_vaults_registered",
      type: "gauge" as const,
      value: count(),
      labels: {},
    },
  ];
}
