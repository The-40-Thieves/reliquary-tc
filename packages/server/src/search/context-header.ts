import type { Database } from "../db/types";

const columns = new WeakMap<Database, boolean>();

export function hasContextHeaderColumn(db: Database): boolean {
  const cached = columns.get(db);
  if (cached !== undefined) return cached;
  const present = (db.prepare("PRAGMA table_info(chunks)").all() as { name: string }[]).some(
    (c) => c.name === "context_header",
  );
  columns.set(db, present);
  return present;
}
