-- Each attempt has its own first-party journey, even on a return visit.
CREATE TABLE visits (
  id TEXT PRIMARY KEY NOT NULL,
  started INTEGER NOT NULL,
  source TEXT NOT NULL,
  campaign TEXT NOT NULL,
  ad TEXT NOT NULL,
  medium TEXT NOT NULL,
  term TEXT NOT NULL,
  resume TEXT UNIQUE,
  interactions INTEGER NOT NULL DEFAULT 0,
  answers TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(answers)),
  email TEXT,
  checkout INTEGER,
  version TEXT NOT NULL DEFAULT 'v1'
);
CREATE INDEX visits_by_email ON visits(email);
CREATE INDEX visits_by_date ON visits(started);

-- The first visit associated with an address owns the assignment.
CREATE TABLE offers (
  email TEXT PRIMARY KEY NOT NULL,
  visit TEXT NOT NULL UNIQUE REFERENCES visits(id),
  code TEXT NOT NULL UNIQUE,
  issued INTEGER NOT NULL,
  arm TEXT NOT NULL,
  discount INTEGER NOT NULL,
  reminder INTEGER NOT NULL,
  unsubscribe TEXT NOT NULL UNIQUE,
  stopped INTEGER,
  reminded INTEGER,
  sent INTEGER,
  attempted INTEGER,
  window_start INTEGER,
  sends INTEGER NOT NULL DEFAULT 0,
  delivery TEXT
);

-- Even two concurrent checkouts can only redeem one code per address.
CREATE TABLE orders (
  id TEXT PRIMARY KEY NOT NULL,
  email TEXT NOT NULL UNIQUE REFERENCES offers(email),
  visit TEXT NOT NULL REFERENCES visits(id),
  purchased INTEGER NOT NULL,
  amount INTEGER NOT NULL CHECK (amount >= 0),
  mode TEXT NOT NULL DEFAULT 'test'
);
CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  visit TEXT NOT NULL REFERENCES visits(id),
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  detail TEXT NOT NULL
);
CREATE INDEX events_by_visit ON events(visit, id);
