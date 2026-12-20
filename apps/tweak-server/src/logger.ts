/** The server handles no secrets: what it logs is public chain data and its own state. */
const debug = process.env.LOG_LEVEL === "debug";

export const logger = {
	/** Routine detail, shown with `LOG_LEVEL=debug`. */
	debug: (message: string) => {
		if (debug) console.warn(`[tweak-server] DEBUG ${message}`);
	},
	info: (message: string) => console.warn(`[tweak-server] ${message}`),
	warn: (message: string) => console.warn(`[tweak-server] WARN ${message}`),
	error: (message: string, err?: unknown) =>
		console.error(`[tweak-server] ERROR ${message}`, err ?? ""),
};
