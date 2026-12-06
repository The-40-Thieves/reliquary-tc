---
title: "find_orphans"
description: "Find notes that nothing else links to (optionally also requiring no outgoing links); a link in a property counts."
editUrl: false
---

Find notes that nothing else links to (optionally also requiring no outgoing links); a link in a property counts. A note whose frontmatter is not valid YAML does not fail the scan: its body is still read and it is named in `warnings`. group_by=folder adds `groups`: the orphan count and oldest/newest mtime per top-level folder, over the whole result. include_attribution adds `attribution`: for each orphan on the returned page, the last write this server recorded (written_at, tool, writer, and agent as the client reported it), or nulls when none was recorded; with group_by each group also gets `writers`, a count per writer. It needs read:provenance; without it the call still succeeds and `attribution_warning` says so. scope_limited=true means your read access does not cover the whole vault: links from notes you cannot read are not counted, so some results may not be real orphans.

| | |
|---|---|
| **Domain** | links |
| **Scopes** | `read:notes` |
| **Access** | read |
| **Tags** | `read-only`, `domain:links` |
| **Profile** | core, full |

## Annotations {#annotations}

| Annotation | Value |
|---|---|
| Read-only | yes |
| Destructive | no |
| Idempotent | no |
| Accepts an idempotency key | no |

`Idempotent` is the advisory MCP `idempotentHint`. `Destructive` is also `yes` for a tool that
asks for confirmation only on some calls.

## Confirmation (human in the loop) {#confirmation-human-in-the-loop}

No human confirmation is required to call this tool.

## Input {#input}

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `vault` | `string` |  | — | Vault id. May be omitted when only one vault is available. length 1–64; pattern `^[a-z0-9_-]+$` |
| `folder` | `string` |  | — | length 1–1024 |
| `limit` | `integer` |  | `100` | range 1–5000 |
| `cursor` | `string` |  | — | — |
| `require_no_outgoing` | `boolean` |  | `false` | — |
| `include_attribution` | `boolean` |  | `false` | Add the last recorded writer and write time per orphan on the page. |
| `group_by` | `enum` |  | — | Group by top-level folder, optionally splitting date-prefixed filenames from other names. One of: `"folder"`, `"folder_pattern"` |
| `exclude` | `string[]` |  | — | Candidate paths to exempt (globs). items ≤ 64 |
| `ignore_link_sources` | `string[]` |  | — | Readable source paths whose links do not rescue orphans (globs). items ≤ 64 |
| `previous_orphans` | `string[]` |  | — | Complete prior orphan paths from the same scope. Return only paths absent from this supplied baseline. items ≤ 5000 |

## Output {#output}

| Field | Type | Always present | Description |
|---|---|---|---|
| `warnings` | `object[]` |  | — |
| `warnings[].path` | `string` | with parent | — |
| `warnings[].reason` | `enum` | with parent | One of: `"frontmatter_yaml"` |
| `warnings[].message` | `string` | with parent | — |
| `warnings_omitted` | `integer` |  | range ≥ -9007199254740991 |
| `notes_read_refused` | `integer` |  | range ≥ -9007199254740991 |
| `vault` | `string` | yes | — |
| `total` | `integer` | yes | range ≥ -9007199254740991 |
| `truncated` | `boolean` | yes | — |
| `next_cursor` | `string \| null` | yes | — |
| `orphans` | `string[]` | yes | — |
| `groups` | `object[]` |  | — |
| `groups[].folder` | `string` | with parent | — |
| `groups[].pattern` | `enum` |  | One of: `"date_prefix"`, `"other"` |
| `groups[].count` | `integer` | with parent | range ≥ -9007199254740991 |
| `groups[].oldest` | `string \| null` | with parent | — |
| `groups[].newest` | `string \| null` | with parent | — |
| `groups[].writers` | `object[]` |  | — |
| `attribution` | `object[]` |  | — |
| `attribution[].path` | `string` | with parent | — |
| `attribution[].written_at` | `string \| null` | with parent | — |
| `attribution[].tool` | `string \| null` | with parent | — |
| `attribution[].writer` | `string \| null` | with parent | — |
| `attribution[].writer_source` | `enum \| null` | with parent | — |
| `attribution[].agent` | `string \| null` | with parent | — |
| `attribution_warning` | `string` |  | — |
| `scope_limited` | `boolean` |  | — |

## Related tools {#related-tools}

Other tools in the `links` domain: [`find_link_cycles`](/tools/reference/find_link_cycles/), [`find_unresolved_links`](/tools/reference/find_unresolved_links/), [`get_backlinks`](/tools/reference/get_backlinks/), [`get_link_strength`](/tools/reference/get_link_strength/), [`get_outgoing_links`](/tools/reference/get_outgoing_links/), [`graph_centrality`](/tools/reference/graph_centrality/), [`graph_communities`](/tools/reference/graph_communities/), [`graph_path_between`](/tools/reference/graph_path_between/), [`prune_hub_links`](/tools/reference/prune_hub_links/), [`rewrite_link`](/tools/reference/rewrite_link/), [`suggest_links`](/tools/reference/suggest_links/), [`vault_health_score`](/tools/reference/vault_health_score/).

Back to the [tool catalog](/tools/tool-catalog/).
