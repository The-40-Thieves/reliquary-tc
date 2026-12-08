// The vault every scenario in managed-writer-scenarios.ts starts from. Replanted before each run,
// so a scenario may assume exactly these files and nothing a previous scenario left behind.

/** A 1x1 transparent PNG. */
export const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

const BOARD = "---\nkanban-plugin: board\n---\n\n## Todo\n\n- [ ] first card\n\n## Done\n\n";

const CANVAS = JSON.stringify({
  nodes: [{ id: "n1", type: "text", text: "one", x: 0, y: 0, width: 100, height: 60 }],
  edges: [],
});

const DRAWING = [
  "---",
  "excalidraw-plugin: parsed",
  "---",
  "",
  "# Excalidraw Data",
  "",
  "## Text Elements",
  "",
  "## Drawing",
  "```json",
  JSON.stringify({ type: "excalidraw", version: 2, source: "test", elements: [], appState: {} }),
  "```",
  "",
].join("\n");

export const VAULT_FILES: Record<string, string> = {
  "a.md":
    "---\ntitle: Alpha\ntags:\n  - x\n---\n# Alpha\n\nAlpha body links to [[b]].\n\n## Other\n\nother text\n",
  "b.md": "# Beta\n\nbeta body\n",
  "hub.md": "# Hub\n\n- [[b]]\n- [[b]]\n- [[missing-note]]\n",
  "table.md": "# Table\n\n| name | n |\n|---|---|\n| zed | 2 |\n| abe | 1 |\n",
  "tasks.md": "# Tasks\n\n- [ ] first task\n- [ ] second task\n",
  "board.md": BOARD,
  "map.canvas": CANVAS,
  "views.base": "views:\n  - type: table\n    name: All\n",
  "drawing.excalidraw.md": DRAWING,
  "templates/note.md": "# Template\n\ntemplate body\n",
  ".obsidian/bookmarks.json": JSON.stringify({
    items: [{ type: "file", ctime: 1, path: "b.md", title: "Beta" }],
  }),
  ".obsidian/workspaces.json": JSON.stringify({
    workspaces: { main: { main: { id: "m", type: "split", children: [] } } },
    active: "main",
  }),
};

/** Files that are not text. */
export const VAULT_BINARY: Record<string, string> = { "att/pic.png": PNG_BASE64 };
