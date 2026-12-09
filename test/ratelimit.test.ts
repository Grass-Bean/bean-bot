import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RateLimit } from '../src/utility/ratelimit.js';

describe('RateLimit', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    });

    afterEach(() => vi.useRealTimers());

    it('starts immediately and reports remaining time without extending the cooldown', () => {
        const limits = new RateLimit();
        const key = 'command:user-a:play';

        expect(limits.getTimeLeft(key)).toBeUndefined();
        limits.setLimit(key, 5_000);
        expect(limits.getTimeLeft(key)).toBe(5_000);

        vi.advanceTimersByTime(1_250);
        expect(limits.getTimeLeft(key)).toBe(3_750);
        vi.advanceTimersByTime(3_750);
        expect(limits.getTimeLeft(key)).toBeUndefined();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('isolates cooldowns by scope, user, command, and guild', () => {
        const limits = new RateLimit();
        limits.setLimit('command:123:play', 100);
        limits.setLimit('voice:123', 200);

        expect(limits.getTimeLeft('command:123:connect')).toBeUndefined();
        expect(limits.getTimeLeft('command:456:play')).toBeUndefined();
        expect(limits.getTimeLeft('voice:456')).toBeUndefined();
        expect(limits.getTimeLeft('command:123:play')).toBe(100);
        expect(limits.getTimeLeft('voice:123')).toBe(200);

        vi.advanceTimersByTime(100);
        expect(limits.getTimeLeft('command:123:play')).toBeUndefined();
        expect(limits.getTimeLeft('voice:123')).toBe(100);
    });

    it('replaces the old timer when a cooldown is renewed', () => {
        const limits = new RateLimit();
        const key = 'voice:guild-a';
        limits.setLimit(key, 100);
        vi.advanceTimersByTime(50);
        limits.setLimit(key, 200);
        expect(vi.getTimerCount()).toBe(1);

        vi.advanceTimersByTime(50);
        expect(limits.getTimeLeft(key)).toBe(150);
        vi.advanceTimersByTime(150);
        expect(limits.getTimeLeft(key)).toBeUndefined();
        expect(vi.getTimerCount()).toBe(0);
    });
});
