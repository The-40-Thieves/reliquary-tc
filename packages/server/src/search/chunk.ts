import { contentHash } from "../vault/paths";
import { type Chunk, type ChunkOptions, splitNote } from "./chunk-core";

export {
  type Chunk,
  type ChunkContext,
  type ChunkOptions,
  chunkContextEnabled,
  chunkContextFields,
  DEFAULT_CHUNK_TOKENS,
  enrichChunkText,
  estimateTokens,
} from "./chunk-core";

export function chunkNote(body: string, opts: ChunkOptions = {}): Chunk[] {
  return splitNote(body, opts).map((chunk) => ({
    ...chunk,
    contentHash: contentHash(chunk.content),
  }));
}
