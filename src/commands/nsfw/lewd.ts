import { 
    SlashCommandBuilder, 
    ChatInputCommandInteraction, 
    EmbedBuilder, 
    ActionRowBuilder, 
    ButtonBuilder, 
    ButtonStyle,
    ChannelType,
    InteractionContextType,
    MessageFlags
} from 'discord.js';
import 'dotenv/config';
import * as cheerio from 'cheerio';
import { logger, setCommandOutcome } from '../../utility/logger.js';
import { reportError } from '../../utility/errorHandler.js';
import { flareSolverrClient, MAX_SCRAPER_RESPONSE_BYTES, ScraperBusyError } from '../../services/FlareSolverrClient.js';

const { LEWD_COMMAND_PLACEHOLDER } = process.env;

function boundedText(value: string, limit: number): string {
    const clean = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim();
    if (clean.length <= limit) return clean;
    let result = '';
    for (const character of clean) {
        if (result.length + character.length > limit - 1) break;
        result += character;
    }
    return `${result}…`;
}

function permittedUrl(value: string, allowedHost: (host: string) => boolean): URL | undefined {
    try {
        const url = new URL(value.startsWith('//') ? `https:${value}` : value);
        if (url.protocol !== 'https:' || url.username || url.password || url.port ||
            !allowedHost(url.hostname) || url.href.length > 2048) return undefined;
        return url;
    } catch {
        return undefined;
    }
}

function isAllowedChannel(interaction: ChatInputCommandInteraction): boolean {
    const channel = interaction.channel;
    if (!interaction.guildId || !channel || !('guildId' in channel) || channel.guildId !== interaction.guildId) return false;

    if (channel.type === ChannelType.GuildText || channel.type === ChannelType.GuildAnnouncement) {
        return channel.nsfw === true;
    }
    if (channel.type === ChannelType.PublicThread || channel.type === ChannelType.PrivateThread || channel.type === ChannelType.AnnouncementThread) {
        const parent = channel.parent;
        return !!parent && parent.guildId === interaction.guildId && parent.nsfw === true &&
            (parent.type === ChannelType.GuildText || parent.type === ChannelType.GuildAnnouncement ||
                parent.type === ChannelType.GuildForum || parent.type === ChannelType.GuildMedia);
    }
    return false;
}

// --- Interfaces ---
interface DoujinData {
    id: string;
    title: string;
    url: string;
    coverImage?: string;
    tags: string[];
    artist: string;
    pages: string;
}

// --- Scraper Function ---
async function getRandomDoujin(): Promise<DoujinData | null | 'busy'> {
    try {
        const data = await flareSolverrClient.fetchRandom() as { status?: unknown; solution?: { response?: unknown; url?: unknown } } | null;

        // 1. Validate Response
        if (!data?.solution || data.status === 'error' ||
            typeof data.solution.response !== 'string' || typeof data.solution.url !== 'string' ||
            Buffer.byteLength(data.solution.response, 'utf8') > MAX_SCRAPER_RESPONSE_BYTES) {
            setCommandOutcome('failed', 'scraper_invalid_response');
            logger.error('scraper.invalid_response', 'FlareSolverr returned an invalid response.', { component: 'scraper' });
            return null;
        }

        const pageHtml = data.solution.response;
        const resolvedUrl = permittedUrl(data.solution.url, host => host === 'nhentai.net' || host === 'www.nhentai.net');
        const galleryMatch = resolvedUrl?.pathname.match(/^\/g\/(\d{1,20})\/?$/);
        if (!resolvedUrl || !galleryMatch) {
            setCommandOutcome('failed', 'scraper_invalid_response');
            logger.error('scraper.invalid_response', 'FlareSolverr returned an invalid gallery URL.', { component: 'scraper' });
            return null;
        }
        const $ = cheerio.load(pageHtml);

        // 2. Extract Data safely
        // Title: often in <h1> or <h2> depending on mobile/desktop view
        let title = $('#info h1.title').text().trim();
        if (!title) title = $('title').text().replace(' » nhentai: hentai doujinshi and manga', '');

        // Cover Image: Target the specific ID #cover
        const imgElement = $('#cover img');
        const coverSrc = imgElement.attr('data-src') || imgElement.attr('src') || '';
        const cover = permittedUrl(coverSrc, host => host === 'nhentai.net' || host.endsWith('.nhentai.net'));

        // Tags: .tag-container contains spans with class .name
        const tags: string[] = [];
        $('.tag-container:contains("Tags") .tags .tag .name').each((_, el) => {
            tags.push($(el).text().trim());
        });

        // Artist
        const artist = $('.tag-container:contains("Artists") .tags .tag .name').first().text().trim() || 'Unknown';

        // Page Count
        const pages = $('.tag-container:contains("Pages") .tags .tag .name').text().trim() || '??';

        return {
            id: galleryMatch[1],
            title: boundedText(title, 256) || 'Unknown Title',
            url: resolvedUrl.href,
            coverImage: cover?.href,
            tags: tags.slice(0, 10).map(tag => boundedText(tag, 80)).filter(Boolean),
            artist: boundedText(artist, 1024) || 'Unknown',
            pages: boundedText(pages, 1024) || '??'
        };

    } catch (error) {
        if (error instanceof ScraperBusyError) {
            setCommandOutcome('rejected', 'scraper_busy');
            return 'busy';
        }
        setCommandOutcome('failed', 'scraper_request_failed');
        reportError(logger, 'scraper.request_failed', 'Failed to fetch content.', error, { component: 'scraper' });
        return null;
    }
}

export default {
    cooldown: 10000,
    data: new SlashCommandBuilder()
        .setName('lewd')
        .setDescription(':D')
        .setNSFW(true)
        .setContexts(InteractionContextType.Guild),

    async execute(interaction: ChatInputCommandInteraction) {
        if (!isAllowedChannel(interaction)) {
            setCommandOutcome('rejected', 'nsfw_channel_required');
            await interaction.reply({ 
                content: '❌ This command can only be used in NSFW channels!', 
                flags: MessageFlags.Ephemeral
            });
            return;
        }

        await interaction.deferReply();

        const doujin = await getRandomDoujin();

        if (doujin === 'busy') {
            await interaction.editReply('The scraper is busy. Please try again shortly.');
            return;
        }

        if (!doujin) {
            // Fallback if scraping fails
            await interaction.editReply(LEWD_COMMAND_PLACEHOLDER || 'Failed to fetch content.');
            return;
        }

        // 3. Create Rich Embed
        const embed = new EmbedBuilder()
            .setTitle(boundedText(`[${doujin.id}] ${doujin.title}`, 256))
            .setURL(doujin.url)
            .setColor(0xED2553) // nHentai Red Brand Color
            .addFields(
                { name: 'Artist', value: doujin.artist, inline: true },
                { name: 'Pages', value: doujin.pages, inline: true },
                { name: 'Tags', value: boundedText(doujin.tags.join(', '), 1024) || 'None' }
            )
            .setFooter({ text: 'nhentai.net', iconURL: 'https://i.imgur.com/uLAimaY.png' })
            .setTimestamp();

        // Only add image if valid URL exists
        if (doujin.coverImage) {
            embed.setImage(doujin.coverImage);
        }

        // 4. Add Buttons for interaction
        const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder().setLabel('Read on nHentai').setStyle(ButtonStyle.Link).setURL(doujin.url)
        );
        if (doujin.coverImage) {
            row.addComponents(new ButtonBuilder().setLabel('Open Cover Image').setStyle(ButtonStyle.Link).setURL(doujin.coverImage));
        }

        await interaction.editReply({ 
            embeds: [embed], 
            components: [row] 
        });
    },
};
