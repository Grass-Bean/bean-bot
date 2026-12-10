import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChannelType, InteractionContextType, MessageFlags } from 'discord.js';

const { axiosPostMock } = vi.hoisted(() => ({ axiosPostMock: vi.fn() }));
vi.mock('axios', () => ({ default: { post: axiosPostMock } }));

import lewdCommand from '../src/commands/nsfw/lewd.js';

const interaction = (overrides: Record<string, unknown> = {}) => ({
    guildId: 'guild-a',
    channel: { type: ChannelType.GuildText, guildId: 'guild-a', nsfw: true },
    reply: vi.fn().mockResolvedValue(undefined),
    deferReply: vi.fn().mockResolvedValue(undefined),
    editReply: vi.fn().mockResolvedValue(undefined),
    ...overrides
}) as any;

describe('/lewd', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('rejects use in a non-NSFW text channel', async () => {
        const channel = { type: ChannelType.GuildText, guildId: 'guild-a', nsfw: false };
        const commandInteraction = interaction({ channel });

        await lewdCommand.execute(commandInteraction);
        expect(commandInteraction.reply).toHaveBeenCalledWith({
            content: '❌ This command can only be used in NSFW channels!',
            flags: MessageFlags.Ephemeral
        });
        expect(commandInteraction.deferReply).not.toHaveBeenCalled();
    });

    it('registers as age-restricted and available only in guilds', () => {
        expect(lewdCommand.data.toJSON()).toMatchObject({ nsfw: true, contexts: [InteractionContextType.Guild] });
    });

    it.each([
        { guildId: null, channel: null },
        { guildId: 'guild-a', channel: null },
        { guildId: 'guild-a', channel: { type: ChannelType.DM } },
        { guildId: 'guild-a', channel: { type: ChannelType.GuildVoice, guildId: 'guild-a', nsfw: true } },
        { guildId: 'guild-a', channel: { type: ChannelType.GuildText, guildId: 'guild-b', nsfw: true } },
        { guildId: 'guild-a', channel: { type: ChannelType.PublicThread, guildId: 'guild-a', parent: null } },
        { guildId: 'guild-a', channel: { type: ChannelType.PublicThread, guildId: 'guild-a', parent: { type: ChannelType.GuildText, guildId: 'guild-a', nsfw: false } } },
        { guildId: 'guild-a', channel: { type: ChannelType.PublicThread, guildId: 'guild-a', parent: { type: ChannelType.GuildText, guildId: 'guild-b', nsfw: true } } },
        { guildId: 'guild-a', channel: { type: ChannelType.PublicThread, guildId: 'guild-a', parent: { type: ChannelType.GuildVoice, guildId: 'guild-a', nsfw: true } } }
    ])('rejects unresolved or disallowed channels before scraping', async overrides => {
        const value = interaction(overrides);
        await lewdCommand.execute(value);
        expect(value.reply).toHaveBeenCalledWith(expect.objectContaining({ flags: MessageFlags.Ephemeral }));
        expect(value.deferReply).not.toHaveBeenCalled();
        expect(axiosPostMock).not.toHaveBeenCalled();
    });

    it.each([
        [ChannelType.PublicThread, ChannelType.GuildForum],
        [ChannelType.PublicThread, ChannelType.GuildMedia],
        [ChannelType.PrivateThread, ChannelType.GuildText],
        [ChannelType.AnnouncementThread, ChannelType.GuildAnnouncement]
    ])('accepts thread type %s with age-restricted parent type %s', async (type, parentType) => {
        axiosPostMock.mockResolvedValue({ data: { status: 'error' } });
        const value = interaction({ channel: { type, guildId: 'guild-a', parent: { type: parentType, guildId: 'guild-a', nsfw: true } } });
        await lewdCommand.execute(value);
        expect(value.deferReply).toHaveBeenCalledOnce();
        expect(axiosPostMock).toHaveBeenCalledOnce();
    });

    it('scrapes and renders normalized metadata', async () => {
        axiosPostMock.mockResolvedValue({
            data: {
                status: 'ok',
                solution: {
                    url: 'https://nhentai.net/g/12345/',
                    response: `
                        <html><head><title>Fallback » nhentai: hentai doujinshi and manga</title></head>
                        <body>
                            <div id="info"><h1 class="title"> Example Title </h1></div>
                            <div id="cover"><img data-src="//t.nhentai.net/cover.jpg"></div>
                            <div class="tag-container">Tags<div class="tags">
                                ${Array.from({ length: 12 }, (_, index) => `<span class="tag"><span class="name">Tag ${index}</span></span>`).join('')}
                            </div></div>
                            <div class="tag-container">Artists<div class="tags"><span class="tag"><span class="name">Artist A</span></span></div></div>
                            <div class="tag-container">Pages<div class="tags"><span class="tag"><span class="name">24</span></span></div></div>
                        </body></html>`
                }
            }
        });
        const commandInteraction = interaction();

        await lewdCommand.execute(commandInteraction);
        expect(axiosPostMock).toHaveBeenCalledWith('http://flaresolverr:8191/v1', expect.objectContaining({
            cmd: 'request.get',
            url: 'https://nhentai.net/random/'
        }), expect.objectContaining({ maxContentLength: 2 * 1024 * 1024, signal: expect.any(AbortSignal) }));
        const payload = commandInteraction.editReply.mock.calls[0][0];
        const embed = payload.embeds[0].toJSON();
        expect(embed.title).toBe('[12345] Example Title');
        expect(embed.image.url).toBe('https://t.nhentai.net/cover.jpg');
        expect(embed.fields.find((field: any) => field.name === 'Tags').value.split(', ')).toHaveLength(10);
        expect(payload.components[0].toJSON().components).toHaveLength(2);
    });

    it('uses fallback metadata when optional fields are missing', async () => {
        axiosPostMock.mockResolvedValue({
            data: {
                solution: {
                    url: 'https://nhentai.net/g/345/',
                    response: '<title>Fallback Title » nhentai: hentai doujinshi and manga</title><div id="cover"><img src="https://t.nhentai.net/fallback.jpg"></div>'
                }
            }
        });
        const commandInteraction = interaction();
        await lewdCommand.execute(commandInteraction);

        const embed = commandInteraction.editReply.mock.calls[0][0].embeds[0].toJSON();
        expect(embed.title).toBe('[345] Fallback Title');
        expect(embed.fields).toEqual(expect.arrayContaining([
            expect.objectContaining({ name: 'Artist', value: 'Unknown' }),
            expect.objectContaining({ name: 'Pages', value: '??' }),
            expect.objectContaining({ name: 'Tags', value: 'None' })
        ]));
    });

    it('serializes a gallery without cover data', async () => {
        axiosPostMock.mockResolvedValue({ data: { solution: {
            url: 'https://nhentai.net/g/12345/',
            response: '<div id="info"><h1 class="title">Title</h1></div>'
        } } });
        const value = interaction();
        await lewdCommand.execute(value);
        const payload = value.editReply.mock.calls[0][0];
        expect(payload.embeds[0].toJSON().image).toBeUndefined();
        expect(payload.components[0].toJSON().components).toHaveLength(1);
    });

    it.each([
        'javascript:alert(1)', 'http://t.nhentai.net/cover.jpg',
        'https://nhentai.net.evil.example/cover.jpg', 'https://user:pass@t.nhentai.net/cover.jpg',
        `https://t.nhentai.net/${'a'.repeat(2100)}`
    ])('omits an invalid or untrusted cover URL', async cover => {
        axiosPostMock.mockResolvedValue({ data: { solution: {
            url: 'https://nhentai.net/g/12345/',
            response: `<div id="info"><h1 class="title">Title</h1></div><div id="cover"><img src="${cover}"></div>`
        } } });
        const value = interaction();
        await lewdCommand.execute(value);
        const payload = value.editReply.mock.calls[0][0];
        expect(payload.embeds[0].toJSON().image).toBeUndefined();
        expect(payload.components[0].toJSON().components).toHaveLength(1);
    });

    it.each([
        'not a url', 'http://nhentai.net/g/123/', 'https://nhentai.net.evil.example/g/123/',
        'https://user@nhentai.net/g/123/', 'https://nhentai.net/not-a-gallery/'
    ])('uses fallback for an invalid or untrusted gallery URL', async url => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        axiosPostMock.mockResolvedValue({ data: { solution: { url, response: '<h1>Title</h1>' } } });
        const value = interaction();
        await lewdCommand.execute(value);
        expect(value.editReply).toHaveBeenCalledWith(expect.any(String));
    });

    it('serializes oversized emoji titles and fields within Discord limits', async () => {
        const longText = '😀'.repeat(2000);
        axiosPostMock.mockResolvedValue({ data: { solution: {
            url: 'https://nhentai.net/g/12345/',
            response: `<div id="info"><h1 class="title">${longText}</h1></div>
                <div class="tag-container">Artists<div class="tags"><span class="tag"><span class="name">${longText}</span></span></div></div>
                <div class="tag-container">Pages<div class="tags"><span class="tag"><span class="name">${longText}</span></span></div></div>
                <div class="tag-container">Tags<div class="tags"><span class="tag"><span class="name">${longText}</span></span></div></div>`
        } } });
        const value = interaction();
        await lewdCommand.execute(value);
        const payload = value.editReply.mock.calls[0][0];
        const embed = payload.embeds[0].toJSON();
        expect(embed.title.length).toBeLessThanOrEqual(256);
        for (const field of embed.fields) expect(field.value.length).toBeLessThanOrEqual(1024);
        for (const text of [embed.title, ...embed.fields.map((field: any) => field.value)]) {
            expect(text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
        }
        expect(payload.components[0].toJSON().components).toHaveLength(1);
    });

    it('uses the configured fallback when FlareSolverr rejects the response', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        axiosPostMock.mockResolvedValue({ data: { status: 'error', message: 'blocked' } });
        const commandInteraction = interaction();
        await lewdCommand.execute(commandInteraction);
        expect(commandInteraction.editReply).toHaveBeenCalledWith(expect.any(String));
    });

    it('handles request exceptions as a failed scrape', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        axiosPostMock.mockRejectedValue(new Error('network'));
        const commandInteraction = interaction();
        await lewdCommand.execute(commandInteraction);
        expect(commandInteraction.editReply).toHaveBeenCalledWith(expect.any(String));
    });

    it('gives a prompt busy response when concurrent scraper slots are occupied', async () => {
        const finish: Array<(value: unknown) => void> = [];
        axiosPostMock.mockImplementation(() => new Promise(resolve => { finish.push(resolve); }));
        const first = interaction();
        const second = interaction();
        const third = interaction();
        const pendingFirst = lewdCommand.execute(first);
        const pendingSecond = lewdCommand.execute(second);
        await vi.waitFor(() => expect(axiosPostMock).toHaveBeenCalledTimes(2));
        await lewdCommand.execute(third);
        expect(third.editReply).toHaveBeenCalledWith('The scraper is busy. Please try again shortly.');
        for (const resolve of finish) resolve({ data: { status: 'error' } });
        await Promise.all([pendingFirst, pendingSecond]);
    });
});
