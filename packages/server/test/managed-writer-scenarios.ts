// One scenario per registered mutating tool, for managed-writer-ownership-loss.test.ts.
//
// `input` builds a call that is valid against the vault in managed-writer-vault.ts. It may make
// earlier calls (ownership is held while it runs) to create what the call under test needs: an
// entity to rename, a capture to commit, a snapshot to restore.
//
// `expect` is what the CONTROL run (ownership held) must show:
//   "writes-vault"    the call succeeds and changes bytes under the vault root;
//   "no-vault-write"  the call succeeds and the vault is byte-identical (state lives in the cache);
//   { refused }       the call is refused with this error code, because the template leaves the
//                     feature off. The vault is byte-identical.
// With ownership lost, every one of them must refuse, the "no-vault-write" ones included.
import type { ToolResult } from "@the-40-thieves/reliquary-tc-shared";
import { PNG_BASE64 } from "./managed-writer-vault";

export interface World {
  vault: string;
  /** Unique per run, for names that must not collide with an earlier run's cache rows. */
  tag: string;
  call(name: string, input: Record<string, unknown>): Promise<ToolResult>;
}

type Input = Record<string, unknown>;
type Build = (w: World) => Input | Promise<Input>;
export type Expectation = "writes-vault" | "no-vault-write" | { refused: string };

export interface Scenario {
  expect: Expectation;
  input(world: World): Input | Promise<Input>;
}

/** The data of a preparatory call, which must succeed. */
async function made(w: World, name: string, input: Input): Promise<Record<string, unknown>> {
  const result = await w.call(name, { vault: w.vault, ...input });
  if (!result.ok) throw new Error(`setup ${name} failed: ${JSON.stringify(result.error)}`);
  return result.data as Record<string, unknown>;
}

const scenario = (expect: Expectation, build: Build): Scenario => ({
  expect,
  input: async (w) => ({ vault: w.vault, ...(await build(w)) }),
});
const writes = (build: Build): Scenario => scenario("writes-vault", build);
const cacheOnly = (build: Build): Scenario => scenario("no-vault-write", build);
const refused = (code: string, input: Input = {}): Scenario =>
  scenario({ refused: code }, () => input);

/** The compare-and-swap hash of a note as it is now (the template requires one to change it). */
const hashOf = async (w: World, path: string): Promise<unknown> =>
  (await made(w, "read_note", { path })).content_hash;

const entity = async (w: World, name: string): Promise<string> =>
  String((await made(w, "create_entity", { type: "concept", name: `${name}-${w.tag}` })).entity_id);

const NOTES: Record<string, Scenario> = {
  write_note: writes(() => ({ path: "new/created.md", content: "# Created\n" })),
  append_note: writes(async (w) => ({
    path: "b.md",
    content: "appended line\n",
    prev_hash: await hashOf(w, "b.md"),
  })),
  patch_note: writes(async (w) => ({
    path: "b.md",
    operation: "append",
    anchor: { type: "heading", heading: "Beta" },
    content: "patched line\n",
    prev_hash: await hashOf(w, "b.md"),
  })),
  delete_note: writes(() => ({ path: "b.md" })),
  move_note: writes(() => ({ from: "b.md", to: "moved/b.md" })),
  copy_note: writes(() => ({ from: "b.md", to: "copied/b.md" })),
  update_frontmatter: writes(() => ({
    path: "a.md",
    operation: "set",
    key: "status",
    value: "done",
  })),
  add_tag: writes(() => ({ path: "a.md", tag: "fresh" })),
  remove_tag: writes(() => ({ path: "a.md", tag: "x" })),
  rewrite_link: writes(() => ({ from_target: "b", to_target: "table", dry_run: false })),
  prune_hub_links: writes(() => ({ path: "hub.md", remove_unresolved: true, dry_run: false })),
  restore_note: writes(async (w) => {
    const prev_hash = await hashOf(w, "b.md");
    await made(w, "append_note", { path: "b.md", content: "to be undone\n", prev_hash });
    const listed = await made(w, "list_snapshots", { path: "b.md" });
    const [first] = listed.snapshots as { id: string }[];
    return { path: "b.md", snapshot_id: first?.id };
  }),
  bulk_create_notes: writes(() => ({ items: [{ path: "bulk/one.md", content: "# One\n" }] })),
  bulk_set_property: writes(() => ({ paths: ["a.md", "b.md"], key: "reviewed", value: true })),
  bulk_move_notes: writes(() => ({
    moves: [{ from: "b.md", to: "bulk-moved/b.md" }],
    dry_run: false,
  })),
  update_task: writes(() => ({ path: "tasks.md", line: 3, set: { status: "done" } })),
  commit_wiki_page: writes(() => ({
    page: { path: "wiki/topic.md", body: "A page about the topic.\n" },
  })),
};

const STRUCTURED: Record<string, Scenario> = {
  create_canvas: writes(() => ({ path: "new.canvas" })),
  update_canvas: writes(() => ({
    path: "map.canvas",
    add_nodes: [{ id: "n2", type: "text", text: "two", x: 10, y: 10, width: 100, height: 60 }],
  })),
  add_kanban_card: writes(() => ({ path: "board.md", column: "Todo", text: "second card" })),
  move_kanban_card: writes(() => ({
    path: "board.md",
    from_column: "Todo",
    to_column: "Done",
    card_text: "first card",
  })),
  create_base: writes(() => ({
    path: "new.base",
    base: { views: [{ type: "table", name: "All" }] },
  })),
  update_base: writes(() => ({
    path: "views.base",
    patch: { add_views: [{ type: "table", name: "Second" }] },
  })),
  format_table: writes(() => ({ path: "table.md" })),
  insert_table_row: writes(() => ({ path: "table.md", values: ["cal", "3"] })),
  insert_table_column: writes(() => ({ path: "table.md", header: "extra" })),
  sort_table_by_column: writes(() => ({ path: "table.md", column: "name" })),
  create_periodic_note: writes(() => ({ period: "daily", date: "2026-01-02" })),
  find_or_create_periodic_note: writes(() => ({ period: "daily", date: "2026-01-03" })),
  append_to_periodic_note: writes(() => ({
    period: "daily",
    date: "2026-01-04",
    content: "entry\n",
  })),
  write_attachment: writes(() => ({ path: "att/new.png", content: PNG_BASE64 })),
  move_attachment: writes(() => ({ from: "att/pic.png", to: "att-moved/pic.png" })),
  delete_attachment: writes(() => ({ path: "att/pic.png" })),
  add_bookmark: writes(() => ({ bookmark: { type: "file", path: "a.md", title: "Alpha" } })),
  remove_bookmark: writes(() => ({ match: { type: "file", path: "b.md" } })),
  save_workspace: writes(() => ({ name: "second", layout: { main: { id: "m", type: "split" } } })),
  open_workspace: writes(() => ({ name: "main" })),
};

const MEMORY: Record<string, Scenario> = {
  reset_vault_cache: cacheOnly(() => ({})),
  enqueue_capture: cacheOnly(() => ({ content: "a captured thought" })),
  commit_capture: writes(async (w) => {
    const queued = await made(w, "enqueue_capture", { content: `capture ${w.tag}` });
    return { capture_id: queued.capture_id, target_path: "captures/thought.md" };
  }),
  // Entities are materialized as notes under memory/, so every entity call rewrites one.
  create_entity: writes((w) => ({ type: "concept", name: `created-${w.tag}` })),
  add_observation: writes(async (w) => ({
    entity_id: await entity(w, "observed"),
    observation: "a fact",
  })),
  update_observation: writes(async (w) => {
    const id = await entity(w, "updated");
    const added = await made(w, "add_observation", { entity_id: id, observation: "first" });
    return { entity_id: id, observation_id: added.observation_id, observation: "second" };
  }),
  link_entities: writes(async (w) => ({
    source_id: await entity(w, "source"),
    target_id: await entity(w, "target"),
    relation_type: "relates_to",
  })),
  unlink_entities: writes(async (w) => {
    const link = {
      source_id: await entity(w, "left"),
      target_id: await entity(w, "right"),
      relation_type: "relates_to",
    };
    await made(w, "link_entities", link);
    return link;
  }),
  rename_entity: writes(async (w) => ({
    entity_id: await entity(w, "old"),
    new_name: `new-${w.tag}`,
  })),
  delete_entity: writes(async (w) => ({ entity_id: await entity(w, "doomed") })),
  start_session: cacheOnly(() => ({ caller: "test" })),
  end_session: cacheOnly(async (w) => ({
    session_id: (await made(w, "start_session", { caller: "test" })).session_id,
  })),
  set_goal: cacheOnly((w) => ({ text: `goal ${w.tag}` })),
  close_goal: cacheOnly(async (w) => ({
    id: (await made(w, "set_goal", { text: `closing ${w.tag}` })).id,
    status: "completed",
  })),
  record_retrieval_feedback: cacheOnly(() => ({ chunk_id: "chunk-1", feedback: 1 })),
  // Takes no vault: the verdict belongs to the caller's session.
  work_result: { expect: "no-vault-write", input: () => ({ result: 1 }) },
  work_forget: cacheOnly(() => ({ episode_id: "episode-1" })),
  // Answers "not available" (no live Obsidian, OS launch off) as data, and opens nothing.
  show_file_in_obsidian: cacheOnly(() => ({ path: "a.md" })),
};

/** The template is headless: no live Obsidian bridge, so the tools that act through one refuse. */
const NO_OBSIDIAN = "requires_live_obsidian";

const OFF_IN_TEMPLATE: Record<string, Scenario> = {
  // Listed by the registry, never dispatched: the template must disable it.
  session_rerun: refused("not_found", { session_id: "s1" }),
  create_excalidraw: refused(NO_OBSIDIAN, { path: "new.excalidraw.md" }),
  update_excalidraw: refused(NO_OBSIDIAN, {
    path: "drawing.excalidraw.md",
    add_elements: [{ id: "e1", type: "rectangle", x: 0, y: 0, width: 10, height: 10 }],
  }),
  execute_template: refused(NO_OBSIDIAN, {
    template: "templates/note.md",
    target: "t.md",
  }),
  trigger_quickadd: refused(NO_OBSIDIAN, { action_name: "capture" }),
  execute_command: refused("execute_command_disabled", { command_id: "app:reload" }),
  update_active_file: refused(NO_OBSIDIAN, { content: "x" }),
  append_active_file: refused(NO_OBSIDIAN, { content: "x" }),
  patch_active_file: refused(NO_OBSIDIAN, {
    operation: "append",
    anchor: { type: "heading", heading: "Beta" },
    content: "x",
  }),
  delete_active_file: refused(NO_OBSIDIAN),
  git_stage: refused(NO_OBSIDIAN, { paths: ["a.md"] }),
  git_commit: refused(NO_OBSIDIAN, { message: "a commit message" }),
  remotely_save_trigger: refused(NO_OBSIDIAN),
};

export const SCENARIOS: Record<string, Scenario> = {
  ...NOTES,
  ...STRUCTURED,
  ...MEMORY,
  ...OFF_IN_TEMPLATE,
};
