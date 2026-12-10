import { afterEach, describe, expect, it, vi } from 'vitest';
import { GatewayIntentBits } from 'discord.js';

const fake = vi.hoisted(() => ({ clients: [] as any[], put: vi.fn().mockResolvedValue([]), login: vi.fn() }));
vi.mock('discord.js', async importOriginal => {
    const actual = await importOriginal<typeof import('discord.js')>();
    const { EventEmitter } = await import('node:events');
    class FakeClient extends EventEmitter {
        commands = new Map();
        commandScope: unknown;
        user = { tag: 'Test#0001', id: '123' };
        constructor(public options: { intents: number[] }) { super(); fake.clients.push(this); }
        async login(token: string) {
            fake.login(token, this.listenerCount(actual.Events.InteractionCreate), this.listenerCount(actual.Events.ClientReady));
            this.emit(actual.Events.ClientReady, this);
            return token;
        }
        destroy() {}
    }
    class FakeRest { setToken() { return this; } put = fake.put; }
    return { ...actual, Client: FakeClient, REST: FakeRest };
});

describe('assembled worker startup', () => {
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

    it('loads and registers real commands before login, then dispatches a slash command', async () => {
        vi.stubEnv('DISCORD_TOKEN', 'synthetic-token');
        vi.stubEnv('CLIENT_ID', '123');
        vi.stubEnv('GUILD_ONLY', 'false');
        vi.stubEnv('GUILD_ID', '');
        await import('../src/index.js');
        await vi.waitFor(() => expect(fake.login).toHaveBeenCalledOnce());
        expect(fake.login).toHaveBeenCalledWith('synthetic-token', 1, expect.any(Number));
        const client = fake.clients[0];
        expect(client.options.intents).toEqual([GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates]);
        const [route, payload] = fake.put.mock.calls[0];
        expect(route).toBe('/applications/123/commands');
        expect(payload.body.map((command: { name: string }) => command.name).sort()).toEqual([...client.commands.keys()].sort());
        expect([...client.commands.keys()].sort()).toEqual([
            'autoplay', 'connect', 'disconnect', 'flip', 'help', 'lewd', 'play', 'queue', 'skip', 'slots'
        ]);
        expect(payload.body.find((command: { name: string }) => command.name === 'lewd')).toMatchObject({ nsfw: true, contexts: [0] });

        const interaction = {
            isChatInputCommand: () => true, client, commandName: 'flip', id: 'interaction', guildId: 'guild', channelId: 'channel',
            user: { id: 'user', username: 'Test', displayAvatarURL: () => 'https://example.com/avatar.png' },
            replied: false, deferred: false, reply: vi.fn().mockResolvedValue(undefined)
        };
        client.emit('interactionCreate', interaction);
        await vi.waitFor(() => expect(interaction.reply).toHaveBeenCalledOnce());
        expect(interaction.reply.mock.calls[0][0].embeds[0].toJSON().description).toContain('Flipped a coin');
    });
});
