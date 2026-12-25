// The Bun-only parts of the board package, and its wasm build.
//
// JavaScript with its own declarations (board-package.d.ts) because the package's declarations pull
// Bun's globals into any program that reads them. The imports are ordinary ones, so every bundler
// follows them: the standalone binary carries the host and the wasm file inside it, and the npm
// build makes dist/board-package.js with the wasm file beside it. Nothing here is looked up in
// node_modules at run time, which neither the binary nor the Docker image has.
import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import wasm from "@the-40-thieves/caravanserai-core/caravanserai_core_wasm.wasm" with {
  type: "file",
};

export { homeHandler } from "@the-40-thieves/caravanserai-core/home";
export { BoardHost, PartialKey } from "@the-40-thieves/caravanserai-core/host";
export { wakeHandler } from "@the-40-thieves/caravanserai-core/wake";

/** The board core's release build. `wasm` is absolute from source and inside the binary, and
 *  relative to this file in the npm build. */
export const readBoardWasm = () =>
  readFileSync(isAbsolute(wasm) ? wasm : join(import.meta.dirname, wasm));
