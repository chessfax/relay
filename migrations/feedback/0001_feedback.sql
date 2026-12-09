-- Beta feedback (docs/feedback.md, decision log PV78). WITHOUT ROWID with a random id, so the order
-- rows are stored in says nothing about the order they arrived in: only the day is kept.
CREATE TABLE feedback (
  id TEXT PRIMARY KEY,
  day TEXT NOT NULL,
  version TEXT NOT NULL,
  features TEXT NOT NULL,
  message TEXT NOT NULL
) WITHOUT ROWID;

CREATE INDEX feedback_by_day ON feedback (day);

-- The day's counts against each budget. A sender is a client key from src/address-key.ts (an HMAC
-- under a key that is never stored) or "relay" for the global budget; the daily cron deletes a day's
-- rows once it has passed.
CREATE TABLE feedback_counts (
  day TEXT NOT NULL,
  budget TEXT NOT NULL,
  sender TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (day, budget, sender)
) WITHOUT ROWID;
