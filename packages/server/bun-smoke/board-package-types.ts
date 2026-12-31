// Compile-time only: `tsc -p tsconfig.bun-smoke.json` fails here when src/boards/board-package.d.ts,
// which is written by hand, no longer matches what the board package exports. This project may see
// Bun's globals, which the package's own declarations need; src/ may not.
import { homeHandler } from "@the-40-thieves/caravanserai-core/home";
import { BoardHost, PartialKey } from "@the-40-thieves/caravanserai-core/host";
import { wakeHandler } from "@the-40-thieves/caravanserai-core/wake";
import type * as declared from "../src/boards/board-package.js";

type Declared = Omit<typeof declared, "readBoardWasm">;

export const real: Declared = { BoardHost, PartialKey, homeHandler, wakeHandler };
