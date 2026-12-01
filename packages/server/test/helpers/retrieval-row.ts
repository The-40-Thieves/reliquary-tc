import type { Database } from "../../src/db/types";

// These fixtures model a single vault; their original retrieval rows omit policy metadata.
// Attach synthetic vault provenance before dispatch, leaving explicitly attributed rows intact.
export function attributeFixtureRetrievals(db: Database): void {
  db.exec(`
    INSERT INTO retrieval_policy (event_group, ts, vault_id)
      SELECT 'fixture:' || id, retrieved_at, 'main' FROM chunk_retrievals WHERE event_group IS NULL;
    UPDATE chunk_retrievals SET event_group = 'fixture:' || id WHERE event_group IS NULL;
  `);
}
