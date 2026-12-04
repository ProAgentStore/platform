-- #1389: what the PLATFORM verified about a run, kept so a resumed run or a fresh engine does not start from nothing.
--
-- One row per (run, key). Only platform-observed facts are written here — the checkout the platform's own start-of-run read found clean and level with
-- its upstream at a head, and a background job's recorded terminal result — never anything the engine said, a topic, or text that resembles work done.
-- `head` is the checkout head the fact was verified against (NULL when the run's base was not verified then); a reader treats a receipt as current only
-- when that head is the head the platform has verified NOW, and as stale or unbound otherwise. Bounded: a run keeps at most 20, each summary clipped.
--
-- Additive and self-contained: nothing else reads it, so rolling the code back leaves it harmless.
CREATE TABLE IF NOT EXISTS run_prerequisites (
  run_id      TEXT NOT NULL,
  key         TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('base_verified', 'job_result')),
  head        TEXT,
  summary     TEXT NOT NULL,
  ref         TEXT,
  recorded_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, key)
);
