-- Preserve the exact secret-gated, budgeted header for chunk FTS divergence rebuilds.
-- NULL keeps the legacy raw/title-and-heading reconstruction path.
ALTER TABLE chunks ADD COLUMN context_header TEXT;
