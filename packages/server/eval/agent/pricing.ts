// Cost of a trial, computed from its token usage. PRICE_TABLE is the only place a price is written.
//
// The rows are list prices per million tokens by model family, as the author knew them when this
// file was written. They were NOT checked against the provider's price list for the model a paid run
// will use: confirm the row (or add a longer, more specific key) before that run. Two things keep a
// wrong row from hiding spend: a model with no row is priced at the table maximum, and the spend
// cap charges the larger of this computed cost and the cost the client itself reports.

export interface TokenUsage {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
}

/** USD per million tokens. */
export interface Price {
  inputPerMTok: number;
  outputPerMTok: number;
  cacheWritePerMTok: number;
  cacheReadPerMTok: number;
}

/** Keyed by a prefix of the model id; the longest matching key wins. */
export const PRICE_TABLE: Readonly<Record<string, Price>> = {
  "claude-haiku": {
    inputPerMTok: 1,
    outputPerMTok: 5,
    cacheWritePerMTok: 1.25,
    cacheReadPerMTok: 0.1,
  },
  "claude-sonnet": {
    inputPerMTok: 3,
    outputPerMTok: 15,
    cacheWritePerMTok: 3.75,
    cacheReadPerMTok: 0.3,
  },
  "claude-opus": {
    inputPerMTok: 15,
    outputPerMTok: 75,
    cacheWritePerMTok: 18.75,
    cacheReadPerMTok: 1.5,
  },
};

export function priceFor(model: string): Price | undefined {
  const key = Object.keys(PRICE_TABLE)
    .filter((k) => model.startsWith(k))
    .sort((a, b) => b.length - a.length)[0];
  return key === undefined ? undefined : PRICE_TABLE[key];
}

/** The most expensive value of every column: what a model with no row is charged. */
export function maxPrice(): Price {
  const rows = Object.values(PRICE_TABLE);
  const top = (pick: (p: Price) => number): number => Math.max(...rows.map(pick));
  return {
    inputPerMTok: top((p) => p.inputPerMTok),
    outputPerMTok: top((p) => p.outputPerMTok),
    cacheWritePerMTok: top((p) => p.cacheWritePerMTok),
    cacheReadPerMTok: top((p) => p.cacheReadPerMTok),
  };
}

export function usageCost(u: TokenUsage, p: Price): number {
  return (
    (u.input * p.inputPerMTok +
      u.output * p.outputPerMTok +
      u.cacheWrite * p.cacheWritePerMTok +
      u.cacheRead * p.cacheReadPerMTok) /
    1_000_000
  );
}

/** Cost of one trial's usage, and the models that had no row (priced at the table maximum). */
export function computeCost(usageByModel: Readonly<Record<string, TokenUsage>>): {
  usd: number;
  unpriced: string[];
} {
  let usd = 0;
  const unpriced: string[] = [];
  for (const [model, usage] of Object.entries(usageByModel)) {
    const price = priceFor(model);
    if (price === undefined) unpriced.push(model);
    usd += usageCost(usage, price ?? maxPrice());
  }
  return { usd, unpriced };
}

/** What a trial counts against the cap: the larger of the computed and the reported cost, or the
 *  trial's full ceiling when it reported no usage (timeout, unparseable output). */
export function chargedUsd(t: {
  computedUsd: number;
  reportedUsd?: number;
  ceilingUsd: number;
  costKnown: boolean;
}): number {
  if (!t.costKnown) return Math.max(t.ceilingUsd, t.computedUsd, t.reportedUsd ?? 0);
  return Math.max(t.computedUsd, t.reportedUsd ?? 0);
}

/** Tokens the run newly paid for at full or write price (cache reads excluded). */
export const billableTokens = (u: TokenUsage): number => u.input + u.cacheWrite + u.output;
