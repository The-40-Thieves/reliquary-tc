import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { verifyRuntimeDirectory } from "./embedder-runtime-integrity.mjs";

const basePackage = "@the-40-thieves/reliquary-tc-embedder-local";
const hostKey = `${process.platform}-${process.arch}`;
const runtimePackage = `${basePackage}-${hostKey}`;
const ortDirKey = Symbol.for("reliquary-tc.ort-dir");

const preset = globalThis[ortDirKey];
let runtimeDir = preset;
if (runtimeDir === undefined) {
  try {
    runtimeDir = dirname(createRequire(import.meta.url).resolve(`${runtimePackage}/package.json`));
  } catch (cause) {
    const error = new Error(
      `The required ONNX runtime package ${runtimePackage} is missing. This usually means the install used --omit=optional/--no-optional, or no runtime is published for this platform (for example, musl).`,
      { cause },
    );
    error.code = "OBTC_EMBEDDER_RUNTIME_MISSING";
    throw error;
  }
}

try {
  const pins = JSON.parse(readFileSync(new URL("./runtime-pins.json", import.meta.url), "utf8"));
  const pin = pins.packages[hostKey];
  if (pin?.name !== runtimePackage || typeof pins.version !== "string") {
    throw new Error("no matching runtime pins for this platform");
  }
  runtimeDir = resolve(runtimeDir);
  const identity = { name: runtimePackage, version: pins.version };
  verifyRuntimeDirectory(
    runtimeDir,
    pin.files,
    preset === undefined || existsSync(join(runtimeDir, "package.json")) ? identity : undefined,
  );
} catch (cause) {
  const error = new Error(
    `ONNX runtime integrity verification failed for ${runtimePackage}: ${cause instanceof Error ? cause.message : String(cause)}. Reinstall the pinned embedder package.`,
    { cause },
  );
  error.code = "OBTC_EMBEDDER_RUNTIME_INTEGRITY";
  throw error;
}
globalThis[ortDirKey] = runtimeDir;

const mod = await import("./embedder.mjs");

export const createEmbeddingProvider = mod.createEmbeddingProvider;
export const defaultModelsDir = mod.defaultModelsDir;
export const weightsPresent = mod.weightsPresent;
export const configureTransformersEnvForOnnxBackend = mod.configureTransformersEnvForOnnxBackend;
export const embedPipelineOptions = mod.embedPipelineOptions;
export const unsupportedPlatformReason = mod.unsupportedPlatformReason;
export const catalogModelNames = mod.catalogModelNames;
export const DEFAULT_MODEL_NAME = mod.DEFAULT_MODEL_NAME;
export const modelInfoByName = mod.modelInfoByName;
