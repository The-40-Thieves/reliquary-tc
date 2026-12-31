// Coordination boards hosted in this server (caravanserai design 0004, sections 2 to 4). Leaf
// schema: imports nothing from config.schema.ts or server.schema.ts. Which vault, folder and personas
// a board answers to is checked against the rest of the config in server.schema.ts's superRefine.
import { z } from "zod";
import { VaultPath, windowsNameProblem } from "../schemas/primitives";

/** A board id: a 26-character Crockford ULID, as the board package names boards. */
const BOARD_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/** A machine key_id: `ed25519:` and the base64url of a 32-byte public key. */
const MACHINE_KEY = /^ed25519:[A-Za-z0-9_-]{43}$/;

/** A peer policy agent: an exact agent id, or `*@<suffix>` with no `@` in the suffix. */
const PEER_AGENT = /^(\*@[A-Za-z0-9._:/+-]+|[A-Za-z0-9._:/+-][A-Za-z0-9._:@/+-]{0,255})$/;

/** What the server takes as a vault path (`normalizeVaultPath`), refused here so that a wrong one
 *  stops the start. */
const BoardFolder = VaultPath.refine(
  (path) => !path.split(/[\\/]+/).some((name) => windowsNameProblem(name) === "reserved_name"),
  "Windows reserved name rejected",
);

const HostedBoardSchema = z
  .object({
    id: z
      .string()
      .regex(BOARD_ID)
      .describe("The board id (a ULID). The board is created with this id on first start."),
    vault: z
      .string()
      .min(1)
      .describe(
        "The vault whose personas and folder ACL decide who may use this board. A persona not bound to this vault gets no access.",
      ),
    folder: BoardFolder.describe(
      "The folder in `vault` this board stands for, a path inside the vault: an absolute path, `..` and a Windows reserved name are rejected. A persona whose scopes the vault's ACL lets write here may send on the board; read-only gets no edges.",
    ),
    approval: z
      .array(z.string().min(1))
      .default([])
      .describe(
        "Message kinds held for a human decision (`reliquary-tc board approve|deny`, or the review pages). Empty: nothing is held.",
      ),
    peers: z
      .array(
        z
          .object({
            machine: z
              .string()
              .regex(MACHINE_KEY)
              .describe(
                "The peer machine's key id: `ed25519:` and the base64url of its 32-byte public key.",
              ),
            agents: z
              .array(z.string().regex(PEER_AGENT))
              .min(1)
              .describe(
                "The agents this machine may speak for: exact agent ids, or `*@suffix` for every `name@suffix` id with exactly one `@` (`*@laptop` covers `codex@laptop`, not `x@cave@laptop`).",
              ),
          })
          .strict(),
      )
      .default([])
      .describe(
        "Peer policy for federation: which machines may speak for which agents. Empty: no machine may.",
      ),
  })
  .strict();

export const BoardsConfigSchema = z
  .object({
    dir: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Directory holding the boards' stores. A relative path is taken from the home directory, as for `cacheDir`. Default: `{cacheDir}/boards`.",
      ),
    hosted: z
      .array(HostedBoardSchema)
      .min(1)
      .describe("The boards this server hosts under `/boards`."),
  })
  .strict();
type BoardsConfig = z.infer<typeof BoardsConfigSchema>;

/** The parts of the server config a `boards` section is checked against. */
interface BoardsContext {
  boards?: BoardsConfig;
  auth: { mode: string; resource?: string };
  vaults: readonly { id: string }[];
  personas?: Record<string, { agent?: string }>;
}

/** The hosts the board package takes an http address on. */
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Whether a board can have its addresses on the origin of `resource`. */
function hasBoardOrigin(resource: string): boolean {
  try {
    const { protocol, hostname } = new URL(resource);
    return protocol === "https:" || (protocol === "http:" && LOOPBACK.has(hostname));
  } catch {
    // No URL at all: `auth.resource`'s own check has said so.
    return true;
  }
}

/** The path of `resource`; undefined when that is no URL, which its own check has said. */
function pathOf(resource: string | undefined): string | undefined {
  return resource === undefined ? undefined : URL.parse(resource)?.pathname;
}

/**
 * Cross-section checks for `boards`: board tokens are bound to the board's addresses on the origin
 * of `auth.resource` and verified as `/mcp` tokens are, so boards need `auth.mode: jwt` with
 * `auth.resource`, on an origin a board can have; no board has the address of the vault endpoint; each
 * board names a configured vault; ids are unique.
 */
export function refineBoards(cfg: BoardsContext, ctx: z.RefinementCtx): void {
  if (cfg.boards === undefined) return;
  if (cfg.auth.mode !== "jwt" || cfg.auth.resource === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["boards"],
      message: `boards need auth.mode "jwt" with auth.resource set: board tokens are bound to a board's address, {origin of auth.resource}/boards/{id}, and checked by this server's own verifier. auth.mode is "${cfg.auth.mode}"${cfg.auth.resource === undefined ? " and auth.resource is not set" : ""}.`,
    });
  }
  if (cfg.auth.resource !== undefined && !hasBoardOrigin(cfg.auth.resource)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["auth", "resource"],
      message: `boards need auth.resource to be an https URL, or an http URL on localhost, 127.0.0.1 or [::1]: the boards' addresses are on its origin. It is "${cfg.auth.resource}".`,
    });
  }
  const own = pathOf(cfg.auth.resource);
  const vaults = new Set(cfg.vaults.map((v) => v.id));
  const seen = new Set<string>();
  cfg.boards.hosted.forEach((board, i) => {
    if (!vaults.has(board.vault)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["boards", "hosted", i, "vault"],
        message: `boards.hosted[${i}].vault "${board.vault}" is not a configured vault id.`,
      });
    }
    if (own === `/boards/${board.id}` || own === `/boards/${board.id}/mcp`) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["auth", "resource"],
        message: `auth.resource "${cfg.auth.resource}" is an address of the board ${board.id} (boards.hosted[${i}]): the vault endpoint needs one of its own, such as {origin}/mcp.`,
      });
    }
    if (seen.has(board.id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["boards", "hosted", i, "id"],
        message: `boards.hosted[${i}].id ${board.id} is listed twice.`,
      });
    }
    seen.add(board.id);
  });
  // Edges are granted per agent id, so two personas speaking as one agent would pool their edges:
  // a read-only persona's token would send with the other's rights.
  const owner = new Map<string, string>();
  for (const [name, persona] of Object.entries(cfg.personas ?? {})) {
    if (persona.agent === undefined) continue;
    const first = owner.get(persona.agent);
    if (first !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["personas", name, "agent"],
        message: `personas.${name}.agent "${persona.agent}" is also personas.${first}.agent: each board agent id belongs to one persona.`,
      });
    }
    owner.set(persona.agent, name);
  }
}
