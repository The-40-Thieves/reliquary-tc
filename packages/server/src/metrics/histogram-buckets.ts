// Histogram bucket boundaries. Moved verbatim out of registry.ts, which sits at biome's per-file
// line cap.

// Log-spaced byte buckets from G2.4 (1k, 10k, 100k, 1M, 10M).
export const RESPONSE_BYTE_BUCKETS = [1_000, 10_000, 100_000, 1_000_000, 10_000_000];

// THE-585 (#5): lock-wait buckets, in seconds. Buckets straddle the configured `busy_timeout`
// (5s) with a second boundary above it (10s) — a timed-out acquisition always measures slightly
// OVER the timeout, so without that second boundary every timeout would collapse into +Inf. The
// 5..10s band is where timeouts land. See docs/design/metrics-registry.md.
export const SQL_LOCK_WAIT_BUCKETS = [0.001, 0.01, 0.1, 0.5, 1, 5, 10];

// THE-585 (#6): retrieval stages are sub-millisecond to low-tens-of-ms individually, so the
// default Prometheus client buckets (which start at 5ms) would put almost every stage in the first
// bucket and report nothing useful. Log-spaced from 0.5ms.
export const RETRIEVAL_STAGE_BUCKETS = [0.0005, 0.002, 0.01, 0.05, 0.25, 1];
