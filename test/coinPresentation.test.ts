import { afterEach, describe, expect, it, vi } from 'vitest';
import { readCoinEmojiIds } from '../src/utility/coinPresentation.js';

describe('coin presentation configuration', () => {
    afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

    it('accepts only numeric IDs and independently ignores missing or invalid values', () => {
        expect(readCoinEmojiIds({})).toEqual({ heads: undefined, tails: undefined });
        expect(readCoinEmojiIds({ GOON_COIN_HEADS: '123456789', GOON_COIN_TAILS: 'invalid/path' }))
            .toEqual({ heads: '123456789', tails: undefined });
        expect(readCoinEmojiIds({ GOON_COIN_HEADS: ' 123 ', GOON_COIN_TAILS: '0' }))
            .toEqual({ heads: undefined, tails: undefined });
    });

    it.each([0, 0.99])('runs without a thumbnail when cosmetic settings are missing (random %s)', async random => {
        vi.resetModules();
        vi.stubEnv('GOON_COIN_HEADS', '');
        vi.stubEnv('GOON_COIN_TAILS', '');
        vi.spyOn(Math, 'random').mockReturnValue(random);
        const { default: command } = await import('../src/commands/gambling/coinflip.js');
        const interaction = { user: { username: 'Bean', displayAvatarURL: () => 'https://example.com/a.png' }, reply: vi.fn().mockResolvedValue(undefined) } as any;
        await command.execute(interaction);
        const embed = interaction.reply.mock.calls[0][0].embeds[0].toJSON();
        expect(embed.description).toContain(random === 0 ? 'Heads' : 'Tails');
        expect(embed.thumbnail).toBeUndefined();
    });
});
