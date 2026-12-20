import type { DatabaseAdapter } from "../db/types";
import type { ElementsRpcClient } from "../elements/rpcClient";
import { logger } from "../logger/sanitizedLogger";

export const MAX_REORG_DEPTH = 100;

export interface ReorgResolution {
	commonAncestorHeight: number;
	rolledBackCount: number;
}

/**
 * Detect common ancestor and roll back orphaned blocks and transaction tweaks.
 */
export async function detectAndResolveReorg(
	conflictingHeight: number,
	rpcClient: ElementsRpcClient,
	db: DatabaseAdapter,
	maxReorgDepth = MAX_REORG_DEPTH,
): Promise<ReorgResolution> {
	logger.warn(`Reorg detected at height ${conflictingHeight}. Searching for common ancestor...`);

	let commonAncestorHeight = -1;
	const startSearchHeight = Math.max(0, conflictingHeight - 1);
	const minSearchHeight = Math.max(0, conflictingHeight - maxReorgDepth);

	for (let h = startSearchHeight; h >= minSearchHeight; h--) {
		const storedBlock = db.getBlockByHeight(h);
		if (!storedBlock) {
			continue;
		}

		try {
			const rpcHash = await rpcClient.getBlockHash(h);
			if (storedBlock.hash.toLowerCase() === rpcHash.toLowerCase()) {
				commonAncestorHeight = h;
				break;
			}
		} catch (err) {
			logger.error(`Error querying RPC for block hash at height ${h} during reorg`, err);
			// Abort: a transient RPC failure must never be mistaken for a deep reorg.
			throw new Error(`Reorg resolution aborted at height ${h}: RPC unavailable`, { cause: err });
		}
	}

	if (commonAncestorHeight === -1) {
		throw new Error(
			`No common ancestor within stored range (${startSearchHeight} down to ${minSearchHeight}); manual intervention required`,
		);
	}

	const rolledBackCount = Math.max(0, startSearchHeight - commonAncestorHeight);
	logger.warn(
		`Common ancestor identified at height ${commonAncestorHeight}. Rolling back ${rolledBackCount} orphaned blocks...`,
	);

	db.transaction(() => {
		// Roll back blocks, tweaks, and outputs/events above common ancestor
		const deletedBlocks = db.deleteBlocksAboveHeight(commonAncestorHeight);
		const deletedTweaks = db.deleteTweaksAboveHeight(commonAncestorHeight);
		const { reorgedOutputsCount, restoredSpendsCount } =
			db.reorgOutputsAndEventsAboveHeight(commonAncestorHeight);
		logger.info(
			`Reorg rollback complete: deleted ${deletedBlocks} blocks, ${deletedTweaks} tweaks, ${reorgedOutputsCount} orphaned outputs, restored ${restoredSpendsCount} spent outputs above height ${commonAncestorHeight}`,
		);
	});

	return {
		commonAncestorHeight,
		rolledBackCount,
	};
}
