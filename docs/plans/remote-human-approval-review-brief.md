# Independent design-review brief

Review the proposed vendor-independent human approval interface for a note
server. This is a defensive architecture and requirements review, not an
assessment of a running service. Work from this brief only. Do not use tools,
inspect the host, contact services, access accounts or credentials, modify
files, construct exploit scenarios, or develop attack or bypass instructions.

## Proposed feature

Remote clients need a consistent way for a human to review an intended note
change even when native MCP form elicitation is unavailable. The server
already enforces tool authorization, vault and path permissions, and
confirmation for protected changes. Keep those controls and the existing
human-controlled CLI and native form paths unchanged.

The initial independent browser interface would be disabled by default. It
would use the existing browser authentication infrastructure with separate,
explicit authorization to review and approve an operation for the appropriate
vault and caller. Browser login and approval of an OAuth connection are not
operation approval. Neither an MCP client's own tool permission, model text,
nor consent to navigate to a URL counts as approval.

A human must be able to inspect the actual proposed effect, including content
policy processing, before deciding. Only authorized reviewers may see the
review content. Pending requests do not grant any authority. The new mechanism
must preserve binding to the reviewed operation, current authorization,
single-use semantics, expiry, and fail-closed handling of cancellation, decline,
stale state, revocation, storage failure and incomplete decisions. Retain only
the minimum necessary review data and bounded audit information. A request
type that lacks a complete review representation must remain unsupported by
the browser mechanism rather than receive a less informative approval path.

The existing native prompt can show the tool, affected vault, target and
proposed replacement size. It deliberately does not display either note body.
This is not informed content review. The proposed portal still has no
implementation. Its review-record lifecycle and explicit operator authority
need an independently reviewed design. Authentication and application data
currently have separate lifecycles.

## Requested response

Provide a concise defensive requirements review:

1. State whether these requirements are sufficient for a design to proceed,
   identifying any missing decisions or evidence.
2. Prioritize requirements for operator authority, content privacy, decision
   integrity, failure behavior, usability, and operational lifecycle.
3. Describe the acceptance criteria for a human reviewer to sign off on the
   design, and which criteria require implementation or actual human testing.
4. Identify safe ways to reduce the initial scope without weakening existing
   authorization or replacing human decisions with automated decisions.

Do not claim the unimplemented interface is secure, give a security
certification, generate implementation code, or propose offensive tests.
Separate known facts from assumptions and open questions.
