CREATE TABLE game_rooms (
  code TEXT PRIMARY KEY NOT NULL,
  version INTEGER NOT NULL,
  snapshot TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX game_rooms_expires_at ON game_rooms (expires_at);
