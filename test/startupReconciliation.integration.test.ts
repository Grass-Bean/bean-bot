import { afterEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({ put: vi.fn().mockRejectedValue(new Error('registration failed')), login: vi.fn(), fatal: vi.fn() }));
vi.mock('discord.js', async importOriginal => {
    const actual = await importOriginal<typeof import('discord.js')>();
    const { EventEmitter } = await import('node:events');
    class FakeClient extends EventEmitter {
        commands = new Map();
        commandScope: unknown;
        login = fake.login;
        destroy() {}
    }
    class FakeRest { setToken() { return this; } put = fake.put; }
    return { ...actual, Client: FakeClient, REST: FakeRest };
});
vi.mock('../src/workerLifecycle.js', () => ({
    WorkerLifecycle: class {
        stopping = false;
        fatal = fake.fatal;
        markReady() {}
        markUnready() {}
        async shutdown() {}
    }
}));

describe('startup registration failure', () => {
    const signals = ['unhandledRejection', 'uncaughtException', 'SIGINT', 'SIGTERM'] as const;
    const originalListeners = new Map(signals.map(signal => [signal, process.listeners(signal)]));
    afterEach(() => {
        for (const signal of signals) {
            for (const listener of process.listeners(signal)) {
                if (!originalListeners.get(signal)!.includes(listener)) process.removeListener(signal, listener as never);
            }
        }
        vi.unstubAllEnvs();
    });

    it('treats failed reconciliation as fatal before Discord login', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        vi.stubEnv('DISCORD_TOKEN', 'synthetic-token');
        vi.stubEnv('CLIENT_ID', '123');
        vi.stubEnv('GUILD_ONLY', 'false');
        await import('../src/index.js');
        await vi.waitFor(() => expect(fake.fatal).toHaveBeenCalledOnce());
        expect(fake.put).toHaveBeenCalledOnce();
        expect(fake.login).not.toHaveBeenCalled();
    });
});
