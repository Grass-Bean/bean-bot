import { logger } from './logger.js';

export type RateLimitKey = `command:${string}:${string}` | `voice:${string}`;

const log = logger.child({ component: 'cooldown' }, { inheritContext: false });

export class RateLimit {
    private readonly cooldowns = new Map<RateLimitKey, {
        expiresAt: number;
        timer: NodeJS.Timeout;
    }>();

    public setLimit(key: RateLimitKey, durationMs: number): void {
        const previous = this.cooldowns.get(key);
        if (previous) clearTimeout(previous.timer);

        const expiresAt = Date.now() + durationMs;
        const timer = setTimeout(() => {
            this.cooldowns.delete(key);
            log.debug('cooldown.expired', 'Cooldown expired.', { key });
        }, durationMs);
        timer.unref();
        this.cooldowns.set(key, { expiresAt, timer });
    }

    public getTimeLeft(key: RateLimitKey): number | undefined {
        const cooldown = this.cooldowns.get(key);
        if (!cooldown) return undefined;

        const remainingMs = cooldown.expiresAt - Date.now();
        return remainingMs > 0 ? remainingMs : undefined;
    }
}

export const rateLimiter = new RateLimit();
