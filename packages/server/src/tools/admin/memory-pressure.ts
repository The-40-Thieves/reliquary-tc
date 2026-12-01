import { z } from "zod";
import type { EmbedderHostStats } from "../../embeddings/host/types";
import { type LinuxMemory, memoryPressureWarnings, readLinuxMemory } from "../../util/linux-memory";

const MIB = 1024 * 1024;
const mb = (n: number | null | undefined) => (n == null ? n : Math.ceil(n / MIB));

export const memoryPressureShape = {
  swap_mb: z.number().optional(),
  footprint_mb: z.number().optional(),
  peak_rss_mb: z.number().optional(),
  over_budget_with_swap: z.boolean().nullable().optional(),
  cgroup: z
    .object({
      current_mb: z.number(),
      high_mb: z.number().nullable().optional(),
      max_mb: z.number().nullable().optional(),
      peak_mb: z.number().optional(),
      swap_mb: z.number().optional(),
      swap_max_mb: z.number().nullable().optional(),
      events: z.object({
        high: z.number().optional(),
        max: z.number().optional(),
        oom: z.number().optional(),
        oom_kill: z.number().optional(),
      }),
      pressure_some_avg10: z.number().optional(),
    })
    .optional(),
  warnings: z.array(z.string()).optional(),
};

type MemoryPressure = z.infer<z.ZodObject<typeof memoryPressureShape>>;

export function createMemoryPressureView(read = readLinuxMemory, now = Date.now) {
  let previous: { sample: LinuxMemory; at: number } | undefined;
  return (rss: number, budgetMb: number | undefined, child?: EmbedderHostStats): MemoryPressure => {
    const sample = read();
    const at = now();
    const warnings = memoryPressureWarnings(
      sample,
      previous?.sample,
      previous ? at - previous.at : undefined,
    );
    previous = { sample, at };
    const c = sample.cgroup;
    const swap = sample.swapBytes;
    const footprint = swap === undefined ? undefined : rss + swap;
    // Child swap is not measured. A known lower bound can establish "over"; otherwise a live
    // child makes the swap-inclusive budget unknown, never a misleading false.
    const over =
      budgetMb === undefined
        ? false
        : footprint !== undefined && footprint + (child?.rssBytes ?? 0) > budgetMb * MIB
          ? true
          : footprint === undefined || child?.pid !== undefined
            ? null
            : false;
    return {
      ...(swap !== undefined
        ? {
            swap_mb: Math.ceil(swap / MIB),
            footprint_mb: Math.ceil((rss + swap) / MIB),
            over_budget_with_swap: over,
          }
        : {}),
      ...(sample.peakRssBytes !== undefined
        ? { peak_rss_mb: Math.ceil(sample.peakRssBytes / MIB) }
        : {}),
      ...(c
        ? {
            cgroup: {
              current_mb: Math.ceil(c.current / MIB),
              high_mb: mb(c.high),
              max_mb: mb(c.max),
              peak_mb: c.peak === undefined ? undefined : Math.ceil(c.peak / MIB),
              swap_mb: c.swap === undefined ? undefined : Math.ceil(c.swap / MIB),
              swap_max_mb: mb(c.swapMax),
              events: c.events,
              pressure_some_avg10: c.pressureSomeAvg10,
            },
          }
        : {}),
      ...(warnings.length ? { warnings } : {}),
    };
  };
}

export type MemoryPressureFields = MemoryPressure;
