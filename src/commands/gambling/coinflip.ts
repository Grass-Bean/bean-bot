import { SlashCommandBuilder, EmbedBuilder, ChatInputCommandInteraction } from 'discord.js';

import 'dotenv/config';
import { readCoinEmojiIds } from '../../utility/coinPresentation.js';
const coinEmojiIds = readCoinEmojiIds(process.env);

export default {
    // 5 seconds (5000 ms) cooldown for this specific command
    cooldown: 5000,
    data: new SlashCommandBuilder()
        .setName('flip')
        .setDescription('Flips a coin!'),
        
    async execute(interaction: ChatInputCommandInteraction) {
        const numfaces = 2;
        const result = Math.floor(Math.random() * numfaces) === 0 ? 'Heads' : 'Tails';
        const emoteId = result === 'Heads' ? coinEmojiIds.heads : coinEmojiIds.tails;

        const embed = new EmbedBuilder()
            .setColor(0xFFD700) // Gold color
            .setAuthor({
                name: interaction.user.username,
                iconURL: interaction.user.displayAvatarURL(),
            })
            .setDescription(`Flipped a coin and got **${result}**`)
            .setTimestamp();
        
        if (emoteId) embed.setThumbnail(`https://cdn.discordapp.com/emojis/${emoteId}.png`);
        

        await interaction.reply({ embeds: [embed] });
    },
};
