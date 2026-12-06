---
type: Fixed
---
- **The `confirm with:` line now runs as printed for a local stdio client.** A server started over stdio with no HTTP transport renders the mint command with its own executable and the config or vault folder it resolved, so it no longer fails when `reliquary-tc` is not on `PATH` or the config is set only in the server's environment. Other callers still see the short form, with no local path.
- **`reliquary-tc elicit` accepts several `--hash` values.** One run mints a token per refused call and prints `<args_hash> <token>` lines (a JSON array with `--json`). Every hash must have a raised request or nothing is minted; `--state-fp` is refused with more than one `--hash`.
- **Windows:** paths in the printed command use forward slashes and double quotes where one spelling runs in every shell. Where Command Prompt needs a different spelling from PowerShell, the refusal adds an `in Command Prompt:` line.
