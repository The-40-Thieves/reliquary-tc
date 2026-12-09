// The doctor views about the index that need config-derived inputs (ACL, exclusion state, the
// embedding width). Lifted out of doctor.ts, which sits against biome's 700-line ceiling; the checks
// and probes themselves live in doctor/index-coverage.ts, doctor/embedding-integrity.ts and
// doctor/cloud-placeholders.ts.
import { makeIndexReadable } from "../../acl";
import {
  type CloudPlaceholdersView,
  probeCloudPlaceholders,
} from "../../doctor/cloud-placeholders";
import {
  type EmbeddingIntegrityView,
  probeEmbeddingIntegrity,
} from "../../doctor/embedding-integrity";
import { type IndexCoverageView, probeIndexCoverage } from "../../doctor/index-coverage";
import { buildAcls } from "../../runtime/acl-build";
import { exclusionStatePath, loadVaultExclusion } from "../../search/index-exclusion";
import {
  cloudPlaceholderDetection,
  detectCloudPlaceholdersStrict,
  type PlaceholderDetector,
} from "../../vault/cloud-placeholders";
import { canonicalizeVaultRoot } from "../../vault/registry";
import type { ResolvedServeConfig } from "../resolve-config";

type DoctorConfig = ResolvedServeConfig["config"];

/** Each vault as an index pass sees it: canonical root, read ACL, Excluded files list. */
function indexedVaults(config: Pick<DoctorConfig, "acl" | "vaults" | "cacheDir">) {
  const { acl, aclByVault } = buildAcls(config.acl, config.vaults);
  const indexReadableFor = makeIndexReadable(acl, aclByVault);
  return config.vaults.map((v) => {
    const root = canonicalizeVaultRoot(v.path);
    return {
      id: v.id,
      root,
      isReadable: indexReadableFor(v.id),
      exclusion: loadVaultExclusion(
        root,
        v.index?.excludePaths,
        exclusionStatePath(config.cacheDir, root),
      ),
    };
  });
}

/** The view behind index.cloud-placeholders. The detection state is always carried; the per-vault
 *  count only under `--probe`, and only where a compiled module can answer. `host` is the test seam. */
interface PlaceholderProbeHost {
  detection: boolean;
  detect: PlaceholderDetector;
  platform: string;
}

const PROCESS_HOST: PlaceholderProbeHost = {
  detection: cloudPlaceholderDetection,
  detect: detectCloudPlaceholdersStrict,
  platform: process.platform,
};

export function cloudPlaceholdersViewFor(
  config: Pick<DoctorConfig, "acl" | "vaults" | "cacheDir" | "indexing">,
  probe: boolean,
  host: PlaceholderProbeHost = PROCESS_HOST,
): CloudPlaceholdersView {
  return {
    mode: config.indexing.cloudPlaceholders ?? "skip",
    detection: host.detection,
    platform: host.platform,
    ...(probe && host.detection
      ? { probe: () => probeCloudPlaceholders(indexedVaults(config), host.detect) }
      : {}),
  };
}

/**
 * The three index views, built together so the doctor command names one call. Without `--probe`
 * nothing here opens cache.db or walks a vault. GH #1160: the embedding width is the config's AFTER
 * sticky resolution, which doctor.ts applies before it calls this.
 */
export async function indexDoctorViews(
  config: DoctorConfig,
  busyTimeoutMs: number,
  probe: boolean,
): Promise<{
  indexCoverage: IndexCoverageView;
  embeddingIntegrity: EmbeddingIntegrityView;
  cloudPlaceholders: CloudPlaceholdersView;
}> {
  const cloudPlaceholders = cloudPlaceholdersViewFor(config, probe);
  if (!probe) return { indexCoverage: {}, embeddingIntegrity: {}, cloudPlaceholders };
  const coverage = await probeIndexCoverage(config.cacheDir, indexedVaults(config), busyTimeoutMs);
  const integrity = await probeEmbeddingIntegrity(
    config.cacheDir,
    config.embeddings.dimensions,
    busyTimeoutMs,
  );
  return {
    indexCoverage: { probe: () => coverage },
    embeddingIntegrity: { probe: () => integrity },
    cloudPlaceholders,
  };
}
