---
type: Security
---
- **Only the bookmark and workspace tools can reach `.obsidian/bookmarks.json` and `.obsidian/workspaces.json`.** The two files were exempt from the `.obsidian` default-deny for every tool, so a caller with note scopes could read, overwrite, move or delete them through `read_note`, `write_note`, `move_note`, `delete_note`, the bulk tools or a resource URI, without holding a bookmark or workspace scope. All of those now get `acl_denied`, as for any other `.obsidian` file. The six tools that own the files work as before, under the same scopes and whitelists. If a client edits these files with note tools, switch it to `list_bookmarks`, `add_bookmark`, `remove_bookmark`, `list_workspaces`, `open_workspace` and `save_workspace`.
