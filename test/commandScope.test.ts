import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseCommandScope } from '../src/commandScope.js';

const { put } = vi.hoisted(() => ({ put: vi.fn().mockResolvedValue(undefined) }));
vi.mock('discord.js', async importOriginal => {
    const actual = await importOriginal<typeof import('discord.js')>();
    return { ...actual, REST: class { setToken() { return this; } put = put; } };
});
import { deployCommands } from '../src/deploy-commands.js';
import lewdCommand from '../src/commands/nsfw/lewd.js';
import { SlashCommandBuilder } from 'discord.js';

describe('command scope', () => {
    afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

    it.each([undefined, '', 'TRUE', 'yes', ' false ', '0'])('rejects invalid scope %s', value => {
        expect(() => parseCommandScope({ GUILD_ONLY: value })).toThrow('GUILD_ONLY');
    });

    it.each([undefined, '', 'abc', ' 123 ', '0'])('requires a valid guild ID in guild mode: %s', value => {
        expect(() => parseCommandScope({ GUILD_ONLY: 'true', GUILD_ID: value })).toThrow('GUILD_ID');
    });

    it('parses explicit guild and global modes', () => {
        expect(parseCommandScope({ GUILD_ONLY: 'true', GUILD_ID: '123456789' })).toEqual({ mode: 'guild', guildId: '123456789' });
        expect(parseCommandScope({ GUILD_ONLY: 'false' })).toEqual({ mode: 'global' });
    });

    it('registers in the chosen scope without requiring a guild ID globally', async () => {
        vi.stubEnv('CLIENT_ID', '123');
        vi.stubEnv('DISCORD_TOKEN', 'test-token');
        vi.stubEnv('GUILD_ID', '');
        await deployCommands(parseCommandScope({ GUILD_ONLY: 'false' }), []);
        await deployCommands(parseCommandScope({ GUILD_ONLY: 'true', GUILD_ID: '456' }), []);
        expect(put.mock.calls).toEqual([
            ['/applications/123/commands', { body: [] }],
            ['/applications/123/guilds/456/commands', { body: [] }]
        ]);
    });

    it('sends interaction contexts only when deploying global commands', async () => {
        vi.stubEnv('CLIENT_ID', '123');
        vi.stubEnv('DISCORD_TOKEN', 'test-token');
        await deployCommands({ mode: 'global' }, [lewdCommand]);
        await deployCommands({ mode: 'guild', guildId: '456' }, [lewdCommand]);
        expect(put.mock.calls[0][1].body[0]).toMatchObject({ contexts: [0], nsfw: true });
        expect(put.mock.calls[1][1].body[0]).not.toHaveProperty('contexts');
        expect(put.mock.calls[1][1].body[0]).toMatchObject({ nsfw: true });
    });

    it('propagates registration failure and restores the prior command contract on rollback', async () => {
        vi.stubEnv('CLIENT_ID', '123');
        vi.stubEnv('DISCORD_TOKEN', 'test-token');
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const command = (name: string) => ({ data: new SlashCommandBuilder().setName(name).setDescription(name), execute: async () => {} });
        const previous = [command('previous')];
        const next = [command('next')];
        const failure = new Error('Discord unavailable');
        await deployCommands({ mode: 'global' }, previous);
        put.mockRejectedValueOnce(failure);
        await expect(deployCommands({ mode: 'global' }, next)).rejects.toBe(failure);
        await deployCommands({ mode: 'global' }, previous);
        expect(put.mock.calls.map(([route, payload]) => [route, payload.body.map((item: { name: string }) => item.name)])).toEqual([
            ['/applications/123/commands', ['previous']],
            ['/applications/123/commands', ['next']],
            ['/applications/123/commands', ['previous']]
        ]);
    });
});
