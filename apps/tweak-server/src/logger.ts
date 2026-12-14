/** The server handles no secrets: what it logs is public chain data and its own state. */
export const logger = {
	info: (message: string) => console.warn(`[tweak-server] ${message}`),
	warn: (message: string) => console.warn(`[tweak-server] WARN ${message}`),
	error: (message: string, err?: unknown) =>
		console.error(`[tweak-server] ERROR ${message}`, err ?? ""),
};
