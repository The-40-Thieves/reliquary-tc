// THE-647 item 2: named persona bundles for multi-agent HTTP deployments. Leaf schema — imports
// only tools.schema.ts (its own leaf, same precedent as vault.schema.ts importing
// auth-acl.schema.ts's AclConfigSchema); must never import config.schema.ts or server.schema.ts.
//
// A persona composes three mechanisms that already exist independently rather than inventing a
// fourth: THE-267 vault binding (`vaultBound` on CallerContext), the JWT scope grant
// (`grantedScopes`), and THE-219 tool-visibility scoping (`ToolVisibilityConfig`). It is
// server-operator CONFIG — who gets issued a JWT carrying which `persona` claim — never a
// caller-visible tool or a runtime-mutable resource; see auth/persona.ts for the resolution.
import { z } from "zod";
import { ToolVisibilityConfigSchema } from "./tools.schema";

/** The board spec's agent_id grammar (caravanserai spec/v1.md section 2): 1 to 256 characters from
 *  `[A-Za-z0-9._:@/+-]`, not starting with `@`, so `@board` is never one. The server checks again
 *  with the board package's own `isAgentId`, so a drift between the two refuses rather than admits. */
const AGENT_ID = /^[A-Za-z0-9._:/+-][A-Za-z0-9._:@/+-]{0,255}$/;

export const PersonaConfigSchema = z.object({
  vaults: z
    .array(z.string())
    .min(1)
    .describe(
      "Vault ids this persona may be bound to. A token's own `vault` claim (when present) must name one of these; absent, the first entry is the default. Resolution FAILS CLOSED on a vault outside this set — never widened to 'any configured vault'.",
    ),
  scopes: z
    .array(z.string())
    .min(1)
    .describe(
      "The scopes a token carrying this persona is granted — REPLACES whatever scopes the token itself carries, never unioned with them, so a persona claim can only narrow or redirect a grant, never widen it beyond what the operator configured here.",
    ),
  toolVisibility: ToolVisibilityConfigSchema.optional().describe(
    "Optional per-persona tool-visibility mask, composed with the server's static `toolVisibility` at the same disabled > hidden > scope_denied > listed chokepoint (the existence-oracle constraint still holds). Can only narrow what the static config already allows, never restore a tool the static config hid or disabled.",
  ),
  // Coordination boards: the agent id a token carrying this persona speaks as. Set by the operator
  // here, never read from a claim the user controls, so a client cannot pick another agent's edges.
  agent: z
    .string()
    .regex(AGENT_ID)
    .optional()
    .describe(
      "The coordination-board agent id this persona speaks as on `/boards` (for example `codex@cave`). Absent: the persona's tokens are not board tokens.",
    ),
  board: z
    .object({
      to: z
        .array(z.string().regex(AGENT_ID))
        .min(1)
        .describe(
          "The only agents this persona may message on a board, or name on a card (as owner, reviewer or the target of a handoff). Other card writes are unaffected.",
        ),
    })
    .strict()
    .optional()
    .describe("Narrows the edges a board grants this persona's agent."),
});
export type PersonaConfig = z.infer<typeof PersonaConfigSchema>;

// A name -> bundle map. Wired into ServerConfigObject as `.optional()` — absent (the default)
// means no persona claim can ever resolve; see auth/persona.ts, which fails closed on an
// unrecognised name rather than falling back to the token's own (wider) scopes.
export const PersonasConfigSchema = z.record(z.string(), PersonaConfigSchema);
export type PersonasConfig = z.infer<typeof PersonasConfigSchema>;
