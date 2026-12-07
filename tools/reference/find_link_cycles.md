---
title: "find_link_cycles"
description: "Detect circular internal-link chains (a -> b -> ..."
editUrl: false
---

Detect circular internal-link chains (a -> b -> ... -> a) in the readable note graph. Returns up to `limit` cycles as ordered path lists. Loops shorter than `min_length` links (default 3, which skips a note and the index it links back to) are skipped, as are loops longer than `max_length`. `folder` limits the cycle members to one folder. `index_names` lists index-note names or globs (for example `index`, `README`, or `{folder}` for a note named like its folder): links between such a note and the notes in its folder or below are left out, and `ignored_index_links` counts them. `property` names one frontmatter property (for example `superseded_by`): only links written in it count, and `min_length` then defaults to 2, since a pair there is a data error. `include_context` adds `link_context`: for each returned cycle, the line each of its links is written on (`line`, `text`), so a loop of pointers (see X, defined in X) can be told from one whose notes hold the fact.

| | |
|---|---|
| **Domain** | links |
| **Scopes** | `read:notes` |
| **Access** | read |
| **Tags** | `read-only`, `domain:links` |
| **Profile** | full only |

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
| `limit` | `integer` |  | `10` | range 1–1000 |
| `min_length` | `integer` |  | — | range 2–1000 |
| `max_length` | `integer` |  | `10` | range 2–1000 |
| `folder` | `string` |  | — | length 1–1024 |
| `index_names` | `string[]` |  | — | items 1–32 |
| `property` | `string` |  | — | length 1–200 |
| `include_context` | `boolean` |  | `false` | — |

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
| `total` | `number` | yes | — |
| `truncated` | `boolean` | yes | — |
| `page_truncated` | `boolean` | yes | — |
| `cycles` | `string[][]` | yes | — |
| `skipped_longer` | `integer` | yes | range ≥ -9007199254740991 |
| `skipped_longer_truncated` | `boolean` | yes | — |
| `skipped_shorter` | `integer` | yes | range ≥ -9007199254740991 |
| `ignored_index_links` | `integer` |  | range ≥ -9007199254740991 |
| `link_context` | `object[][]` |  | — |
| `link_context[][].from` | `string` | with parent | — |
| `link_context[][].to` | `string` | with parent | — |
| `link_context[][].line` | `integer` |  | range ≥ -9007199254740991 |
| `link_context[][].text` | `string` |  | — |
| `link_context[][].truncated` | `boolean` |  | — |
| `link_context[][].property` | `string` |  | — |
| `link_context[][].more` | `integer` |  | range ≥ -9007199254740991 |
| `link_context[][].missing` | `boolean` |  | — |
| `context_truncated` | `boolean` |  | — |

## Related tools {#related-tools}

Other tools in the `links` domain: [`find_orphans`](/tools/reference/find_orphans/), [`find_unresolved_links`](/tools/reference/find_unresolved_links/), [`get_backlinks`](/tools/reference/get_backlinks/), [`get_link_strength`](/tools/reference/get_link_strength/), [`get_outgoing_links`](/tools/reference/get_outgoing_links/), [`graph_centrality`](/tools/reference/graph_centrality/), [`graph_communities`](/tools/reference/graph_communities/), [`graph_path_between`](/tools/reference/graph_path_between/), [`prune_hub_links`](/tools/reference/prune_hub_links/), [`rewrite_link`](/tools/reference/rewrite_link/), [`suggest_links`](/tools/reference/suggest_links/), [`vault_health_score`](/tools/reference/vault_health_score/).

Back to the [tool catalog](/tools/tool-catalog/).
