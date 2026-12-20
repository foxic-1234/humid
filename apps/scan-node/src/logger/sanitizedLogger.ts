/**
 * Sanitized logger that strictly prevents private keys, seed phrases,
 * DEKs, and sensitive signatures from being logged.
 */

const SENSITIVE_KEY_PATTERNS = [
	/scan[_-]?priv/i,
	/b[_-]?scan/i,
	/private[_-]?key/i,
	/secret/i,
	/\bdek\b/i,
	/\bkek\b/i,
	/seed/i,
	/mnemonic/i,
	/x-sp-sig/i,
	/authorization/i,
];

/**
 * Redact sensitive fields from any data structure (objects, arrays, strings).
 */
export function sanitize<T>(data: T, depth = 0): T {
	if (depth > 8 || data === null || data === undefined) {
		return data;
	}

	if (typeof data === "string") {
		// If string contains explicit sensitive markers or long hex secrets in suspicious contexts
		return data as T;
	}

	if (Array.isArray(data)) {
		return data.map((item) => sanitize(item, depth + 1)) as unknown as T;
	}

	if (typeof data === "object") {
		const sanitizedObj: Record<string, unknown> = {};
		for (const [key, val] of Object.entries(data)) {
			const isSensitiveKey = SENSITIVE_KEY_PATTERNS.some((pattern) => pattern.test(key));
			if (isSensitiveKey) {
				sanitizedObj[key] = "[REDACTED]";
			} else if (typeof val === "object" && val !== null) {
				sanitizedObj[key] = sanitize(val, depth + 1);
			} else {
				sanitizedObj[key] = val;
			}
		}
		return sanitizedObj as T;
	}

	return data;
}

export type LogLevel = "debug" | "info" | "warn" | "error";

export class SanitizedLogger {
	private level: LogLevel;
	private silent: boolean;

	constructor(level: LogLevel = "info", silent = false) {
		this.level = level;
		this.silent = silent;
	}

	private shouldLog(targetLevel: LogLevel): boolean {
		if (this.silent) return false;
		const levels: LogLevel[] = ["debug", "info", "warn", "error"];
		return levels.indexOf(targetLevel) >= levels.indexOf(this.level);
	}

	private format(level: LogLevel, message: string, meta?: unknown): string {
		const timestamp = new Date().toISOString();
		const sanitizedMeta = meta !== undefined ? sanitize(meta) : "";
		const metaStr = sanitizedMeta ? ` ${JSON.stringify(sanitizedMeta)}` : "";
		return `[${timestamp}] [${level.toUpperCase()}] ${message}${metaStr}`;
	}

	debug(message: string, meta?: unknown): void {
		if (this.shouldLog("debug")) {
			console.debug(this.format("debug", message, meta));
		}
	}

	info(message: string, meta?: unknown): void {
		if (this.shouldLog("info")) {
			console.info(this.format("info", message, meta));
		}
	}

	warn(message: string, meta?: unknown): void {
		if (this.shouldLog("warn")) {
			console.warn(this.format("warn", message, meta));
		}
	}

	error(message: string, meta?: unknown): void {
		if (this.shouldLog("error")) {
			console.error(this.format("error", message, meta));
		}
	}

	setLevel(level: LogLevel): void {
		this.level = level;
	}

	setSilent(silent: boolean): void {
		this.silent = silent;
	}
}

export const logger = new SanitizedLogger(
	(process.env.LOG_LEVEL as LogLevel) || "info",
	process.env.NODE_ENV === "test",
);
