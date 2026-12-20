import { existsSync } from "node:fs";

import { LocalKmsProvider } from "../accounts/kms";
import { rotateMasterKey } from "../accounts/rotateMasterKey";
import { SqliteAdapter } from "../db/sqliteAdapter";

const HEX_KEY = /^[0-9a-f]{64}$/i;

/**
 * Re-wrap the stored data keys with a new master key. Reads `DB_PATH`, `KMS_LOCAL_MASTER_KEY` (the
 * key in use) and `NEW_KMS_LOCAL_MASTER_KEY` from the environment, never from arguments, so the keys
 * stay out of the process list. Returns the exit code.
 */
export async function rotateMasterKeyCommand(
	env: Record<string, string | undefined>,
	print: (line: string) => void,
): Promise<number> {
	const dbPath = env.DB_PATH || "scan-node.db";
	const current = env.KMS_LOCAL_MASTER_KEY ?? "";
	const next = env.NEW_KMS_LOCAL_MASTER_KEY ?? "";
	if (!HEX_KEY.test(current) || !HEX_KEY.test(next)) {
		print("KMS_LOCAL_MASTER_KEY and NEW_KMS_LOCAL_MASTER_KEY must both be 64 hex characters.");
		return 2;
	}
	if (current.toLowerCase() === next.toLowerCase()) {
		print("The new master key is the same as the current one.");
		return 2;
	}
	// Opening a missing file would create an empty database and report success.
	if (!existsSync(dbPath)) {
		print(`No database at ${dbPath}.`);
		return 2;
	}
	const db = new SqliteAdapter(dbPath);
	try {
		const result = await rotateMasterKey(
			db,
			new LocalKmsProvider(current),
			new LocalKmsProvider(next),
		);
		print(`Re-wrapped: ${result.rewrapped}. Already on the new key: ${result.alreadyNew}.`);
		if (result.changedMeanwhile > 0) {
			print(
				`${result.changedMeanwhile} account(s) changed during the run and keep the old key. Stop the node and run this again.`,
			);
			return 1;
		}
		print("Done. Set KMS_LOCAL_MASTER_KEY to the new key, then start the node.");
		return 0;
	} catch (error) {
		print(error instanceof Error ? error.message : String(error));
		return 1;
	} finally {
		db.close();
	}
}

if (import.meta.main) {
	process.exit(await rotateMasterKeyCommand(process.env, (line) => console.error(line)));
}
