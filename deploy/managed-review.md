# Managed-vault deployment candidate

The first browser-approval release targets an isolated Linux container with a
dedicated writable vault. The deployment template and administrative preflight
below do **not** enable browser approval by themselves. Ordinary native MCP
confirmation and CLI confirmation remain unchanged.

The marked runtime admits a refused `write_note` overwrite for review and runs
an approved one only when both `managedReview.enabled` keys are also set, at
the root and on the vault. Both are off by default, and the implementation has
not been independently reviewed. Setup, the reviewer's and the caller's view,
limits and the read-only operator commands are on the
[Managed review](https://docs.the40thieves.dev/reliquary-tc/deployment/managed-review)
page. Templates for the acceptance evidence that is still missing are in
[`managed-review-evidence.md`](managed-review-evidence.md).

## Isolation contract

Use `compose.managed-review.yml` in a dedicated Compose project with a reviewed,
digest-pinned server image and a dedicated configuration file. Set
`RELIQUARY_TC_MANAGED_IMAGE` and `RELIQUARY_TC_MANAGED_CONFIG` explicitly. Configure
one vault, the bundled authorization server, authenticated HTTP, and the intended
HTTPS issuer and audience in that configuration. A local reverse proxy can reach
the loopback-published HTTP port. Do not mount the Docker socket in the service.

Start from `config/managed-review.example.json`. Replace its reserved example
origin and resource URL, configure permitted clients and explicit note ACLs,
and provision the authorization server before allowing remote access. The
example is a configuration skeleton, not a working public service.

The template sets `RELIQUARY_TC_MANAGED_REVIEW_DEPLOYMENT=1`. The server checks
the resolved configuration before constructing its runtime. It requires the
hardened profile, the dedicated vault and cache paths, authenticated HTTP with
the HTTPS bundled issuer and its `/mcp` resource, and revocable token IDs.
It refuses stdio, live bridges, command execution, OS launching, explicit
custom provider modules, raw argument capture, automatic sessions, and
scheduled wiki-page generation. Disable `add_vault` and `session_rerun` using
`toolVisibility.disabled`, not merely by hiding them.
Local Plur command execution and the Git-sync webhook configuration are also
refused in the marked service.
The marked deployment also restricts the CLI to serving, existing `auth`
administration, and help/version/error reporting. Independent one-shot
operations, including synchronization, are not part of the running managed
service. The Git-sync entry point also refuses the deployment marker before
starting its supervisor. Follow the stopped-service provisioning contract for
filesystem maintenance rather than running these commands against the live vault.

Marked startup also requires a current Linux native addon. Before stores or
listeners are constructed, the server checks the Linux mount namespace for
the expected read-only root, configuration and parent mounts, separate
writable vault and cache mounts, and no additional mounts under `/data`.
It verifies existing canonical, distinct
vault and cache directories and acquires a nonblocking exclusive advisory
lease on the vault directory itself. The lease lives in native process state
until process exit, not in the cache or an application-visible note file.
There is no follower mode. An unavailable lease, unsupported platform or
missing native primitive refuses startup. Ordinary deployments without this
marker retain JavaScript fallback support.

The native addon also checks that the current vault directory still has the
identity of the held lease. Marked startup installs a process-lifetime check
of the canonical vault and cache directory identities and the current mount
layout. The common synchronous file write, move, delete, directory creation,
batch, governed note persistence and trace append boundaries require that
check before mutating. Ordinary deployments install no such check.

The lease coordinates participating service processes. It does not prove mount
ownership, exclude non-participating writers, authenticate a reviewer, or
enable browser approval. The trusted-host isolation contract remains mandatory.

Before binding listeners, marked startup requires current ownership of the
resolved vault root and enables full SQLite synchronization for the service's
OAuth authority connection. It invalidates interrupted review histories and
records interrupted execution as uncertain, never restoring a decision.
Ordinary authority database opens do not perform this recovery.

Existing native write tools remain available under their normal authorization and
confirmation rules, subject to the dedicated deployment restrictions above.
The proposed browser review covers only one existing note replacement; it is not
a replacement for the native mutation surface.

The template runs as UID/GID 1000, with a read-only root filesystem, no added
capabilities and no new privileges. Its three separate named volumes are:

| Volume | Mount | Access |
| --- | --- | --- |
| `managed-root` | `/data` | Read-only; private to the service |
| `managed-vault` | `/data/vault` | Writable only by this service |
| `managed-cache` | `/data/cache` | Writable only by this service; never share, even read-only |

The cache contains durable identity, signing material, and other private
server state. Do not share the parent volume either. Other applications must
not write the managed vault: no host editor, writable bind mount, sync
container, second server, or other independent writer. Only a reader explicitly
trusted with the entire vault may mount the vault volume read-only. Other
readers must use the normal authenticated service and its access policy.

Administrators and the container host remain trusted. Provisioning, backups, and
storage maintenance must happen with the service stopped. Review ownership
requirements again before starting it after any change. A container setting does
not prove that uncoordinated writes are impossible; in-process write paths and
the reviewed operation must still be coordinated and validated.

### Before enabling the review service

The exact replacement check and write run synchronously inside the server.
Independent processes are outside that synchronization boundary. The
deployment must therefore establish and retain all of the following:

- Exactly one service instance can mutate the managed volume. Do not use
  the Git-sync image or run synchronization, a second CLI server, an editor
  or other writable utility against the live volume.
- Vault roots, configured folders, cache, traces, temporary workspaces and
  supporting services must have their intended separate ownership and paths.
  Exclude writable aliases and out-of-band maintenance.
- Start with fresh private server state. Review legacy session traces separately
  during stopped-service provisioning. Marked runtime maintenance prunes cache
  traces, not legacy vault trace files; OAuth housekeeping remains available.
- Verify that every enabled server mutation affecting the vault uses the
  coordinated synchronous storage boundary. Include note/attachment tools,
  batch operations, generated memory and maintenance, not just `write_note`.
  Account for background work and child processes explicitly.
- Restrict external-application launching and other operations that would
  introduce independently executing writers. Ordinary tool authorization
  remains necessary even in an isolated deployment.

The container preflight does not audit the application configuration,
process lifecycle or those code paths. This checklist is not automated
activation approval.

## Configuration diagnostics

Three switches must all be set before a vault offers managed review: the
`RELIQUARY_TC_MANAGED_REVIEW_DEPLOYMENT=1` marker, the root
`managedReview.enabled` key, and `managedReview.enabled` on the vault. With
any of them missing the feature is off and the service runs as before. When
at least one is set and another is missing, startup prints one line on
standard error naming the missing ones. A deployment that sets none prints
nothing.

A marked service also prints a line for each of these. None refuses startup:

- `transports.http.allowedHosts` does not include the issuer host. Requests
  for the review pages and the MCP endpoint under that name are then refused.
- `transports.http.trustedProxies` is empty or still the template placeholder
  `192.0.2.1`, a reserved documentation address. Replace it with the address
  the reverse proxy's connections arrive from as the service sees it. For the
  loopback-published port of this template that is normally the gateway
  address of the Compose project's network, not `127.0.0.1`. Without it,
  every browser and client behind the proxy shares one per-source request
  budget. List only a proxy you control.
- `writes.requireCas` is off. The hardened profile turns it on, so this
  appears only when the configuration turns it off. Leaving it on is
  recommended, not required.

`reliquary-tc doctor` reports the same findings as the `managedReview.config`
check, and adds whether the marked service would refuse the configuration.
The marked deployment still refuses `doctor`, because some of its probes
open the cache database for writing. Run it from the host, without the
marker, against the same configuration file: it then reports the marker as
missing and notes that it read its own environment, not the service's. The
lines and the check name configuration keys and vault ids only, never a
configured value.

## Administrative preflight

With the intended service running, from this repository run:

```sh
node scripts/managed-vault-deployment.mjs <running-container>
```

The command reads limited Docker mount and service metadata. It checks the
non-root identity, read-only root, privileges, namespace and port settings,
separate local volumes and other container attachments to those volumes.
It never prints environment variables or volume contents. It exits nonzero
when a required condition is missing or inspection is unavailable.

This is a point-in-time deployment diagnostic, not an attestation, credential,
or runtime authorization decision. It cannot establish that the host
administrator will preserve the isolation boundary, inspect all in-process
writers, or verify the server configuration and exact effect consistency.
Do not use a successful preflight as authorization to activate browser approval.

## Container smoke

```sh
node scripts/managed-review-smoke.mjs <image> [--revision <sha>] [--port N] [--timeout-ms N]
```

Run this on a Linux host with Docker and Compose, never against a live
deployment: it creates its own Compose project, volumes and synthetic
configuration and removes them again, also after a failure. It provisions the
stopped service with `auth as set-password` and `auth as vaults set`, starts
this template, runs the administrative preflight (`--json`), and checks health
200, unauthenticated MCP 401, the review inbox 404 without a session, refusal
of a second marked instance on the same volumes, and exit status 0 on stop.

Two of those checks fail, naming the marker, when the service runs without
`RELIQUARY_TC_MANAGED_REVIEW_DEPLOYMENT=1`. The `preflight` check also reads
the running container's environment for exactly that entry; it prints no
environment value. The administrative preflight script itself does not look
at the marker. The inbox check accepts only the 404 the review routes write,
with the body `Review unavailable`. A service started without the marker
does not register those routes and answers a plain `404 Not Found`, which
fails the check.

It prints one JSON result record on standard output and exits nonzero when a
check fails. The `managed-review-smoke` job of `ci-docker.yml` runs it against
the image built from the commit.

The smoke signs nobody in and makes no review decision. A pass is a startup and
isolation smoke for one image. It is not acceptance of the review flow, and it
does not enable browser approval.

## Validation to date

Disposable Linux container tests exercised UID 1000, a read-only root and
parent mount, no effective capabilities and `NoNewPrivs: 1`. A read-only
observer could read the synthetic vault note, could not write it, and could
not see the synthetic private-cache fixture. The administrative preflight
passed while both fixture containers were running.

The current local server bundle also booted with the split volumes, a
read-only configuration mount and networking disabled: health returned 200
and an unauthenticated MCP request returned 401. This smoke used the JavaScript
fallback and no vector extension or model weights. It is not release-image
acceptance or an end-to-end browser approval test. All disposable volumes and
containers were removed.

A subsequent disposable bundle smoke exercised the startup restriction with
the bundled authorization server enabled but unclaimed. An incompatible raw
trace-capture setting was refused (exit 1), while a compatible configuration
started and returned health 200 and unauthenticated MCP 401. This was an
offline JavaScript-fallback smoke, not browser or release-image acceptance.

The current marked-startup contract supersedes that fallback smoke. A compiled
Linux native lease test passed, and the current disposable server bundle
refused forced JavaScript fallback and concurrent marked service startup.
The running service remained healthy; after shutdown, a new service process
acquired the lease and returned health 200 and unauthenticated MCP 401.

A later rebuild of the server bundle with the mount-layout check started in
the required isolated Linux configuration and returned health 200 and
unauthenticated MCP 401. The administrative deployment preflight also passed.
All fixture containers and volumes were disposable. This check is not a
continuous mount or writer attestation.

A subsequent disposable rebuild included the current native held-directory
check and shared storage mutation checks. The service started offline,
returned health 200 and unauthenticated MCP 401, and the installed native
addon exposed the current identity primitive. A concurrent marked service
on the same fixture volumes was refused; the first service remained healthy.
The containers and volumes were removed. This was a startup and lease
smoke, not a managed mutation-surface or human review acceptance test.

The later current-bundle smoke reused that disposable native image base
and rebuilt the server bundle with the new private review lifecycle
and policy code. With networking disabled and fresh fixture volumes,
health returned 200, unauthenticated MCP returned 401, and the inactive
review route returned 404. The native ownership primitive was present.
Concurrent marked startup exited 1; the first service remained healthy.
The disposable overlay image, containers and volumes were removed.
This is still a startup smoke, not a fresh release-image or authenticated
mutation-surface acceptance test.

The subsequent current-bundle overlay included the listener cleanup,
private requester status composition and exact replacement postcondition
changes. Using the existing native image, fresh private volumes and no
network access, the service returned health 200, unauthenticated MCP
POST 401 and inactive review 404. Normal shutdown exited 0. All disposable
resources were removed and their absence checked. This does not establish
live review admission, authorized execution, complete writer accounting or
fresh release-image acceptance.

The next offline native-image overlay exercised normal administrative
provisioning and the existing OAuth login, consent and PKCE flow for a
disposable operator and static client. With explicit note ACLs and a
vault-bound persona, the managed inbox returned 200 and was empty.
Ordinary create, read, CAS append and read succeeded through MCP. An
unsupported client's overwrite was refused, and a form-capable client's
overwrite required native confirmation. Both left the exact appended
note unchanged. Normal shutdown exited 0; disposable resources were
removed. No human overwrite decision was automated. Full enabled-writer
accounting, fresh release-image acceptance, HTTPS proxy testing and the
live browser operation lifecycle are still outstanding.
