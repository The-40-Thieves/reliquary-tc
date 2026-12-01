import { describe, expect, it, vi } from "vitest";
import { registeredVaultGauge } from "../src/metrics/registered-vault-gauge";

describe("registered vault gauge policy", () => {
  it("omits the registry gauge for a bound caller without reading the count", () => {
    const count = vi.fn(() => 3);
    expect(registeredVaultGauge(true, count)).toEqual([]);
    expect(count).not.toHaveBeenCalled();
  });

  it.each([false, undefined])("retains the operator gauge for binding %s", (bound) => {
    expect(registeredVaultGauge(bound, () => 3)).toEqual([
      { name: "reliquary_tc_vaults_registered", type: "gauge", value: 3, labels: {} },
    ]);
  });
});
