export interface RateLimiterOptions {
	readPerMin?: number;
	readPerAccountMin?: number;
	writePerMin?: number;
	registrationsPerIp24h?: number;
	readPerIpMinute?: number;
	writePerIpMinute?: number;
	registrationPerIpDay?: number;
}

export class RateLimiter {
	private windows = new Map<string, number[]>();
	private readPerMin: number;
	private readPerAccountMin: number;
	private writePerMin: number;
	private registrationsPerIp24h: number;

	constructor(options: RateLimiterOptions = {}) {
		this.readPerMin = options.readPerMin ?? options.readPerIpMinute ?? 120;
		this.readPerAccountMin = options.readPerAccountMin ?? 60;
		this.writePerMin = options.writePerMin ?? options.writePerIpMinute ?? 10;
		this.registrationsPerIp24h =
			options.registrationsPerIp24h ?? options.registrationPerIpDay ?? 10;
	}

	private isAllowed(key: string, limit: number, windowMs: number, nowMs?: number): boolean {
		const now = nowMs ?? Date.now();
		const timestamps = this.windows.get(key) || [];
		const validTimestamps = timestamps.filter((t) => now - t < windowMs);

		if (validTimestamps.length >= limit) {
			this.windows.set(key, validTimestamps);
			return false;
		}

		validTimestamps.push(now);
		this.windows.set(key, validTimestamps);
		return true;
	}

	checkReadRate(ip: string, accountId?: string, nowMs?: number): boolean {
		// Default 120 req/min per IP
		const ipAllowed = this.isAllowed(`read:ip:${ip}`, this.readPerMin, 60 * 1000, nowMs);
		if (!ipAllowed) return false;

		// Default 60 req/min per account
		if (accountId) {
			const accAllowed = this.isAllowed(
				`read:acc:${accountId.toLowerCase()}`,
				this.readPerAccountMin,
				60 * 1000,
				nowMs,
			);
			if (!accAllowed) return false;
		}

		return true;
	}

	checkWriteRate(ip: string, nowMs?: number): boolean {
		// Default 10 req/min per IP
		return this.isAllowed(`write:ip:${ip}`, this.writePerMin, 60 * 1000, nowMs);
	}

	checkRegistrationRate(ip: string, nowMs?: number): boolean {
		// Default 10 accounts per IP per 24 hours
		return this.isAllowed(`reg:ip:${ip}`, this.registrationsPerIp24h, 24 * 60 * 60 * 1000, nowMs);
	}

	prune(maxAgeMs = 24 * 60 * 60 * 1000, nowOverrideMs?: number): void {
		const now = nowOverrideMs ?? Date.now();
		for (const [key, timestamps] of this.windows.entries()) {
			const valid = timestamps.filter((t) => now - t < maxAgeMs);
			if (valid.length === 0) {
				this.windows.delete(key);
			} else {
				this.windows.set(key, valid);
			}
		}
	}

	clear(): void {
		this.windows.clear();
	}
}

export const defaultRateLimiter = new RateLimiter();
