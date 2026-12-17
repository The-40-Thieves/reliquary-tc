-- The held envelope itself: its RFC 8785 bytes, which hash to the row's ref. A human deciding a
-- hold (the review page or the CLI) sees exactly the bytes the approval covers. NULL only on rows
-- held before this column existed; the gate fills it on the next identical retry.
ALTER TABLE board_holds ADD COLUMN envelope TEXT;
