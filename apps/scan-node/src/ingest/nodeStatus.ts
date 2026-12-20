export type SyncState = "synced" | "syncing" | "error" | "idle";

/** The ingest engine's sync state, as reported by GET /v1/info. */
export class NodeStatus {
	syncState: SyncState = "idle";
}

export const nodeStatus = new NodeStatus();
