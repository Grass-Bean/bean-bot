import { afterEach, describe, expect, it, vi } from 'vitest';

const { post } = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock('axios', () => ({ default: { post } }));
import { FlareSolverrClient } from '../src/services/FlareSolverrClient.js';

describe('FlareSolverrClient admission', () => {
    afterEach(() => { vi.useRealTimers(); vi.resetAllMocks(); vi.unstubAllEnvs(); });

    it('uses a configured local service endpoint', async () => {
        vi.stubEnv('FLARESOLVERR_URL', 'http://127.0.0.1:8191/v1');
        post.mockResolvedValue({ data: 'ok' });
        await expect(new FlareSolverrClient().fetchRandom()).resolves.toBe('ok');
        expect(post).toHaveBeenCalledWith('http://127.0.0.1:8191/v1', expect.anything(), expect.anything());
    });

    it('rejects excess concurrent requests immediately and releases capacity on completion', async () => {
        let finish!: (value: unknown) => void;
        post.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        post.mockResolvedValue({ data: 'next' });
        const client = new FlareSolverrClient('http://localhost', 1000, 1);
        const first = client.fetchRandom();
        await Promise.resolve();
        await expect(client.fetchRandom()).rejects.toMatchObject({ name: 'ScraperBusyError' });
        expect(post).toHaveBeenCalledOnce();
        finish({ data: 'first' });
        await expect(first).resolves.toBe('first');
        await expect(client.fetchRandom()).resolves.toBe('next');
    });

    it('times out and aborts even if the adapter never settles, retaining its slot until it does', async () => {
        vi.useFakeTimers();
        let finish!: (value: unknown) => void;
        post.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        post.mockResolvedValue({ data: 'recovered' });
        const client = new FlareSolverrClient('http://localhost', 50, 1);
        const first = client.fetchRandom();
        const timedOut = expect(first).rejects.toMatchObject({ name: 'ScraperTimeoutError' });
        await Promise.resolve();
        const signal = post.mock.calls[0][2].signal as AbortSignal;
        await vi.advanceTimersByTimeAsync(50);
        await timedOut;
        expect(signal.aborted).toBe(true);
        await expect(client.fetchRandom()).rejects.toMatchObject({ name: 'ScraperBusyError' });
        finish({ data: 'late' });
        await vi.advanceTimersByTimeAsync(0);
        await expect(client.fetchRandom()).resolves.toBe('recovered');
    });
});
