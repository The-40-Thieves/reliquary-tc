---
type: Added
---
- Add opt-in `embeddings.idleReleaseSeconds` for local in-process model sessions. Wait for active embeddings to finish before disposing the session, then reload lazily on the next embed; process RSS may not fall.
