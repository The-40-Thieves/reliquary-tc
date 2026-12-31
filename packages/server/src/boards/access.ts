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
import { decodeJwt, errors } from "jose";
import type { FolderAcl } from "../acl";
import { AuthRejection, type AuthRejectionReason } from "../auth/jwt";
import { narrowToTokenScopes, type PersonasAt, resolvePersona } from "../auth/persona";
import { allowedResources, boardResources, namesABoard } from "../auth/resource-set";
import type { TokenVerifier } from "../auth/verifier";
import type { AuthRejectionDetail } from "../transports/http-auth";
import { evaluatePathAcl, pathScopesRequired, pathScopesSatisfied } from "../vault/acl-path";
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
  /** When the token expires, in seconds since the Unix epoch. A wake stream closes then, and an
   *  inbox call stops waiting. */
  expiresAt?: number;
}

/** The two places a board takes tokens at: its MCP endpoint, and its home (A2A and the wake stream). */
export type BoardEndpoint = "mcp" | "home";

/** How a host decides who a token is and whether it may use a board. */
export interface BoardAccess {
  /**
   * The caller a bearer token speaks as at one endpoint of a board, or undefined to refuse it. Throws
   * when the check itself fails, which says nothing about the token.
   */
  caller(
    token: string,
    at: { board: string; endpoint: BoardEndpoint },
  ): Promise<BoardCaller | undefined>;
  /** Whether `caller` may use `board` at all (read its inbox, ready list, wake stream). */
  member(caller: BoardCaller, board: string): boolean;
  /**
   * Whether `caller`'s token may send on `board`. The edges are the agent's, so they hold for every
   * token of its persona; this is what one token may do, which can be less.
   */
  mayWrite(caller: BoardCaller, board: string): boolean;
}

/**
 * The token check of the board package's handlers (`authenticate`): the caller, when it may use the
 * board, or undefined to refuse the token. They read its `agent` and `expiresAt`.
 */
export async function memberAt(
  access: BoardAccess,
  token: string,
  board: string,
  endpoint: BoardEndpoint,
): Promise<BoardCaller | undefined> {
  const caller = await access.caller(token, { board, endpoint });
  return caller !== undefined && access.member(caller, board) ? caller : undefined;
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

/** What signing in to a hosted board asks of the board host. `auth/` takes these as functions. */
export interface BoardSignIn {
  /** The scopes a client should ask for: to read and to send, and what the folder's rules ask for. A
   *  client told of too few signs in, is refused and signs in again. */
  scopes: (id: string) => string[];
  /** The personas with a role on the board an address names. Each names only the board's vault, since
   *  a token bound to another one is refused there. */
  personasAt: PersonasAt;
}

export function boardSignIn(
  resource: string,
  personas: Personas,
  hosted: readonly HostedBoard[],
  aclFor: (vault: string) => FolderAcl | undefined,
): BoardSignIn {
  const boards = new Map(hosted.map((b) => [b.id, b]));
  const byAddress = new Map(
    hosted.flatMap((b) => {
      const { home, mcp } = boardResources(resource, b.id);
      return [[home, b] as const, [mcp, b] as const];
    }),
  );
  /** Whether an address is a board's that is not configured. */
  const gone = (address: string) =>
    namesABoard(resource, address) && !allowedResources(resource).includes(address);
  return {
    scopes(id) {
      const board = boards.get(id);
      const asked = board ? pathScopesRequired(aclFor(board.vault), boardPaths(board.folder)) : [];
      return [...new Set([READ_SCOPE, WRITE_SCOPE, ...asked])];
    },
    personasAt(address, scopes) {
      const board = byAddress.get(address);
      // A board that is not configured has no personas; the vault endpoint is not ours to decide.
      if (board === undefined) return gone(address) ? {} : undefined;
      const token = new Set(scopes);
      const fits = (p: Persona) =>
        boardRole(p, board, aclFor, narrowToTokenScopes(new Set(p.scopes), token)) !== "none";
      return Object.fromEntries(
        Object.entries(personas ?? {})
          .filter(([, p]) => fits(p))
          .map(([name, p]) => [name, { ...p, vaults: [board.vault] }]),
      );
    },
  };
}

/** The reasons that say the check itself failed. Every other one is about the token. */
const CHECK_FAILURES: ReadonlySet<AuthRejectionReason> = new Set([
  "idp_unavailable",
  "registry_lost",
  "misconfigured",
]);

/**
 * True when a verifier threw `e` without deciding about the token: its keys or the registry were not
 * to be had, or something else broke. The endpoints then answer 503, so that a client keeps its
 * token and tries again.
 */
export function tokenCheckFailed(e: unknown): boolean {
  if (!(e instanceof AuthRejection)) return true;
  if (CHECK_FAILURES.has(e.reason)) return true;
  // `classifyJwtFailure` calls whatever it does not know `malformed`; of those, only jose's own errors
  // are about the token.
  return (
    e.reason === "malformed" && e.cause !== undefined && !(e.cause instanceof errors.JOSEError)
  );
}

/**
 * Board access from this server's own verifier and personas (design 0004 section 3). `verifier` is
 * `buildBoardsVerifier`'s, bound to the addresses of all boards; which of them a token names is
 * checked here against the board and endpoint of the request. `resource` is `auth.resource`. As on
 * `/mcp`, an authorization-server token narrows its persona's scopes while a hand-minted one gets all
 * of them. `refused` is told why a token was refused; the client is not.
 */
export function personaBoardAccess(
  verifier: TokenVerifier,
  resource: string,
  personas: Personas,
  hosted: readonly HostedBoard[],
  aclFor: (vault: string) => FolderAcl | undefined,
  refused: (detail: AuthRejectionDetail) => void = () => {},
): BoardAccess {
  const boards = new Map(hosted.map((b) => [b.id, b]));
  const role = (caller: BoardCaller, board: string): BoardRole => {
    const hostedBoard = boards.get(board);
    const persona = personas?.[caller.persona];
    if (hostedBoard === undefined || persona === undefined) return "none";
    if (caller.vault !== undefined && caller.vault !== hostedBoard.vault) return "none";
    return boardRole(persona, hostedBoard, aclFor, caller.scopes);
  };
  /** Whether a verified token names an address that is good at `at`. The home locator is good at every
   *  endpoint of the board, the MCP endpoint's address only there (caravanserai spec section 14). */
  const bound = (token: string, at: { board: string; endpoint: BoardEndpoint }): boolean => {
    const named = [decodeJwt(token).aud ?? []].flat();
    const { home, mcp } = boardResources(resource, at.board);
    return named.includes(home) || (at.endpoint === "mcp" && named.includes(mcp));
  };
  return {
    async caller(token, at) {
      let verified: Awaited<ReturnType<TokenVerifier["verify"]>>;
      try {
        verified = await verifier.verify(token);
      } catch (e) {
        if (!(e instanceof AuthRejection) || tokenCheckFailed(e)) throw e;
        const { reason, caller, expStillFuture } = e;
        refused({ reason, caller, expStillFuture });
        return undefined;
      }
      const refuse = (reason: AuthRejectionReason) => {
        refused({ reason, caller: verified.caller, expStillFuture: false });
        return undefined;
      };
      if (!bound(token, at)) return refuse("audience_mismatch");
      if (verified.persona === undefined) return refuse("persona_denied");
      const resolved = resolvePersona(verified.persona, verified.vault, personas);
      if (!resolved.ok) return refuse("persona_denied");
      const agent = personas?.[verified.persona]?.agent;
      if (agent === undefined || !isAgentId(agent)) return refuse("persona_denied");
      const caller: BoardCaller = {
        agent,
        persona: verified.persona,
        ...(verified.keyPurpose === "as"
          ? { scopes: narrowToTokenScopes(resolved.resolution.scopes, verified.scopes) }
          : {}),
        ...(verified.vault !== undefined ? { vault: verified.vault } : {}),
        ...(verified.expiresAt !== undefined ? { expiresAt: verified.expiresAt } : {}),
      };
      // `memberAt` refuses this one.
      if (role(caller, at.board) === "none") refuse("persona_denied");
      return caller;
    },
    member: (caller, board) => role(caller, board) !== "none",
    mayWrite: (caller, board) => role(caller, board) === "write",
  };
}
