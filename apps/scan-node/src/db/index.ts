import { SqliteAdapter } from "./sqliteAdapter";
import type { DatabaseAdapter } from "./types";

export * from "./schema";
export * from "./sqliteAdapter";
export * from "./types";

export function createDatabase(dbPath = ":memory:"): DatabaseAdapter {
	return new SqliteAdapter(dbPath);
}
