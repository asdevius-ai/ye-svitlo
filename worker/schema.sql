CREATE TABLE IF NOT EXISTS subs (
  id TEXT PRIMARY KEY,
  endpoint TEXT NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  settings TEXT NOT NULL,
  created INTEGER NOT NULL,
  updated INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sent (
  sub_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT,
  at INTEGER NOT NULL,
  PRIMARY KEY (sub_id, key)
);

-- Анонімні відкриття застосунку: випадковий id пристрою (без особистих даних), раз на день.
CREATE TABLE IF NOT EXISTS visits (
  date TEXT NOT NULL,
  device TEXT NOT NULL,
  platform TEXT NOT NULL,
  installed INTEGER NOT NULL,
  PRIMARY KEY (date, device)
);

-- Щоденні лічильники: push_sent, push_failed, subscribe, unsubscribe.
CREATE TABLE IF NOT EXISTS daily (
  date TEXT NOT NULL,
  metric TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (date, metric)
);

CREATE TABLE IF NOT EXISTS state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated INTEGER NOT NULL
);
