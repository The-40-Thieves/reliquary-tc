export const RECYCLE_DEBOUNCE_MS = 30_000;

let idleRecycles = 0;

export function countIdleRecycle(): void {
  idleRecycles += 1;
}

export function idleRecycleTotal(): number {
  return idleRecycles;
}
