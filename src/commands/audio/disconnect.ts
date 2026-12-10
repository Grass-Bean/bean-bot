import { SlashCommandBuilder, ChatInputCommandInteraction, MessageFlags } from 'discord.js';
import { audioInteractionController } from '../../audio/AudioInteractionController.js';
import { guildAudioSessionManager } from '../../audio/GuildAudioSessionManager.js';
import { logger, setCommandOutcome } from '../../utility/logger.js';
import { reportError } from '../../utility/errorHandler.js';
import { sendCommandErrorResponse, sendCommandResponse } from '../../utility/discordTask.js';

export default {
    data: new SlashCommandBuilder()
        .setName('disconnect')
        .setDescription('Disconnects the bot from the voice channel'),
        
    async execute(interaction: ChatInputCommandInteraction) {
        // 1. Ensure this is happening inside a guild (server)
        if (!interaction.guild || !interaction.member) {
            setCommandOutcome('rejected', 'server_only');
            await interaction.reply({ 
                content: '❌ **Server only**\nUse this command in a server.',
                flags: MessageFlags.Ephemeral
            });
            return;
        }

        // 2. disconnect
        let disconnected: boolean;
        try {
            if (!await audioInteractionController.ensureCanControl(interaction)) return;
            disconnected = guildAudioSessionManager.disconnect(interaction.guild.id);
        } catch (error) {
            setCommandOutcome('failed', 'disconnect_error');
            reportError(logger, 'command.disconnect_failed', 'Could not disconnect from voice.', error);
            await sendCommandErrorResponse(() => interaction.reply({
                content: '❌ **Couldn’t disconnect**\nPlease try again.',
                flags: MessageFlags.Ephemeral 
            }));
            return;
        }

        if (disconnected) {
            await sendCommandResponse('disconnect', true, () => interaction.reply({ content: '🔌 Disconnected from the voice channel.' }));
        } else {
            setCommandOutcome('rejected', 'not_connected');
            await sendCommandResponse('disconnect', false, () => interaction.reply({
                content: 'ℹ️ **Nothing to disconnect**\nI’m not connected to a voice channel.',
                flags: MessageFlags.Ephemeral
            }));
        }
    }
}
