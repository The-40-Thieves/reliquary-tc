/** Identical enriched text from different raw bodies must never share a vector. */
export function dedupKey(bodySha: string, contentHash: string): string {
  return `${bodySha}:${contentHash}`;
}
