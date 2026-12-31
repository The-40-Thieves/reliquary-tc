// Who may use a hosted coordination board, and what they may send (caravanserai design 0004,
// sections 3 and 4). The agent id comes from the persona the token resolves to, never from a claim
// the user controls; the edges come from the personas bound to the board's vault and that vault's
// folder ACL on the board's folder. Node-safe: only the standalone package's pure parts are used.

import type { EdgeRule } from "@the-40-thieves/caravanserai-standalone/policy";
import { isAgentId } from "@the-40-thieves/caravanserai-standalone/tokens";
import {
  grantsScope,
  type PersonasConfig,
  type ServerConfig,
} from "@the-40-thieves/reliquary-tc-shared";
import type { FolderAcl } from "../acl";
import { narrowToTokenScopes, resolvePersona } from "../auth/persona";
import type { TokenVerifier } from "../auth/verifier";
import { evaluatePathAcl, pathScopesSatisfied } from "../vault/acl-path";
import { normalizeVaultPath } from "../vault/paths";

export type HostedBoard = NonNullable<ServerConfig["boards"]>["hosted"][number];
/** The server's personas section; undefined when the config has none. */
type Personas = ServerConfig["personas"];
type Persona = NonNullable<PersonasConfig>[string];

/** A verified board token: the agent it speaks as and the persona that names it. */
export interface BoardCaller {
  agent: string;
  persona: string;
  /** What an authorization-server token left of the persona's scopes. Unset: all of them. */
  scopes?: ReadonlySet<string>;
  /** The one vault the token is bound to. Unset: any of the persona's vaults. */
  vault?: string;
  /** When the token expires, in seconds since the Unix epoch. A wake stream closes then. */
  expiresAt?: number;
}

/** How a host decides who a token is and whether it may use a board. */
export interface BoardAccess {
  /** The caller a bearer token speaks as, or undefined to refuse it. */
  caller(token: string): Promise<BoardCaller | undefined>;
  /** Whether `caller` may use `board` at all (read its inbox, ready list, wake stream). */
  member(caller: BoardCaller, board: string): boolean;
  /**
   * Whether `caller`'s token may send on `board`. The edges are the agent's, so they hold for every
   * token of its persona; this is what one token may do, which can be less.
   */
  mayWrite(caller: BoardCaller, board: string): boolean;
}

/** What a persona may do on a board: send (write), only read, or nothing. */
export type BoardRole = "write" | "read" | "none";

/** The scopes a persona needs to read, or to send on, a board standing for a vault folder. */
const READ_SCOPE = "read:notes";
const WRITE_SCOPE = "write:notes";

/** The paths that decide a board's access: its folder, and a note in it. A rule is usually written
 *  `coord/**`, which names what is in the folder and not the folder itself. */
function boardPaths(folder: string): string[] {
  const dir = normalizeVaultPath(folder);
  return dir === "" ? ["note.md"] : [dir, `${dir}/note.md`];
}

/**
 * A persona's role on a board. `none` unless the persona names an agent and is bound to the board's
 * vault; then `write` when its scopes grant writing notes and the vault's ACL lets it write the
 * board's folder, `read` when it may only read there, and `none` when it may not even read. As for a
 * note, the ACL is both its path lists and the scopes its rules ask for.
 * `scopes` are the persona's own unless a token narrowed them.
 */
export function boardRole(
  persona: Persona,
  board: HostedBoard,
  aclFor: (vault: string) => FolderAcl | undefined,
  scopes: Iterable<string> = persona.scopes,
): BoardRole {
  if (persona.agent === undefined || !isAgentId(persona.agent)) return "none";
  if (!persona.vaults.includes(board.vault)) return "none";
  const acl = aclFor(board.vault);
  const paths = boardPaths(board.folder);
  if (!paths.every((path) => pathScopesSatisfied(acl, path, scopes))) return "none";
  const may = (op: "read" | "write", scope: string) =>
    grantsScope(scopes, scope) &&
    paths.every((path) => evaluatePathAcl(acl, op, path, scopes).allowed);
  if (may("write", WRITE_SCOPE)) return "write";
  return may("read", READ_SCOPE) ? "read" : "none";
}

/**
 * The edge rows for one board (design 0004 section 4). A writer may send every card kind to
 * `@board`, and may message every other agent on the board and name it on a card (as owner,
 * reviewer or the target of a handoff), or only those its `board.to` names. A reader gets no rows.
 * Anything no row allows is denied by the standalone evaluator.
 */
export function boardEdges(
  board: HostedBoard,
  personas: Personas,
  aclFor: (vault: string) => FolderAcl | undefined,
): EdgeRule[] {
  const members = Object.values(personas ?? {})
    .map((p) => ({ persona: p, role: boardRole(p, board, aclFor) }))
    .filter((m) => m.role !== "none");
  const agents = [...new Set(members.map((m) => m.persona.agent as string))];
  const rows: EdgeRule[] = [];
  for (const { persona, role } of members) {
    if (role !== "write") continue;
    const agent = persona.agent as string;
    rows.push({ subject: agent, action: "send:*", resource: "@board" });
    const reach = persona.board?.to ?? agents;
    for (const other of reach) {
      if (other === agent) continue;
      // Naming an agent on a card delivers to it, so it needs the same permission as a message.
      for (const action of ["send:message", "send:card.notify"])
        rows.push({ subject: agent, action, resource: other });
    }
  }
  return rows;
}

/**
 * Board access from this server's own verifier and personas (design 0004 section 3). `verifier`
 * must be bound to the boards' own addresses, so a token minted for the vault endpoint never verifies.
 * Every verifier failure refuses, as on `/mcp`, and as there an authorization-server token narrows
 * its persona's scopes while a hand-minted one gets all of them.
 */
export function personaBoardAccess(
  verifier: TokenVerifier,
  personas: Personas,
  hosted: readonly HostedBoard[],
  aclFor: (vault: string) => FolderAcl | undefined,
): BoardAccess {
  const boards = new Map(hosted.map((b) => [b.id, b]));
  const role = (caller: BoardCaller, board: string): BoardRole => {
    const hostedBoard = boards.get(board);
    const persona = personas?.[caller.persona];
    if (hostedBoard === undefined || persona === undefined) return "none";
    if (caller.vault !== undefined && caller.vault !== hostedBoard.vault) return "none";
    return boardRole(persona, hostedBoard, aclFor, caller.scopes);
  };
  return {
    async caller(token) {
      let verified: Awaited<ReturnType<TokenVerifier["verify"]>>;
      try {
        verified = await verifier.verify(token);
      } catch {
        return undefined;
      }
      if (verified.persona === undefined) return undefined;
      const resolved = resolvePersona(verified.persona, verified.vault, personas);
      if (!resolved.ok) return undefined;
      const agent = personas?.[verified.persona]?.agent;
      if (agent === undefined || !isAgentId(agent)) return undefined;
      return {
        agent,
        persona: verified.persona,
        ...(verified.keyPurpose === "as"
          ? { scopes: narrowToTokenScopes(resolved.resolution.scopes, verified.scopes) }
          : {}),
        ...(verified.vault !== undefined ? { vault: verified.vault } : {}),
        ...(verified.expiresAt !== undefined ? { expiresAt: verified.expiresAt } : {}),
      };
    },
    member: (caller, board) => role(caller, board) !== "none",
    mayWrite: (caller, board) => role(caller, board) === "write",
  };
}
