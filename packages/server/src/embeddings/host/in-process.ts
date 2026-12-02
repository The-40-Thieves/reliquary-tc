import type { EmbedderHost, EmbedderHostState, EmbedderRecycleReason } from "./types";

/** What a loaded embedder package session exposes: just the embed call. */
export interface LoadedEmbedder {
  embed(texts: string[], opts?: unknown): Promise<number[][]>;
}

/** The model runs inside this process. The loader owns memoization (the provider's session() memo
 *  already keeps a rejected load from being retained), so this host calls it on every embed and only
 *  tracks state. */
export function createInProcessHost(load: () => Promise<LoadedEmbedder>): EmbedderHost {
  let state: EmbedderHostState = "idle";
  let recycles = 0;
  const session = async (): Promise<LoadedEmbedder> => {
    state = "loading";
    try {
      const loaded = await load();
      state = "ready";
      return loaded;
    } catch (error) {
      state = "failed";
      throw error;
    }
  };
  return {
    kind: "in-process",
    embed: async (texts, opts) => (await session()).embed(texts, opts),
    // Burst-end recycling is still a counted no-op here. Opt-in idle release is
    // owned by the package's shared session, not by this individual host.
    recycle: async (_reason: EmbedderRecycleReason) => {
      recycles += 1;
    },
    stats: async () => ({ state, restarts: 0, recycles }),
    snapshot: () => ({ state, restarts: 0, recycles }),
    close: async () => {},
  };
}
