import { observeDiscordTask } from '../../utility/discordTask.js';
import { 
    SlashCommandBuilder, 
    EmbedBuilder, 
    ActionRowBuilder, 
    ButtonBuilder, 
    ButtonStyle, 
    MessageFlags, 
    ChatInputCommandInteraction, 
    ButtonInteraction,
    ComponentType,
} from 'discord.js';

interface CommandInfo {
    name: string;
    description: string;
}

export default {
    data: new SlashCommandBuilder()
        .setName('help')
        .setDescription('List all available commands with descriptions'),
    
    async execute(interaction: ChatInputCommandInteraction) {
        // Defer the reply first
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        const commands: CommandInfo[] = [...interaction.client.commands.values()]
            .filter(command => command.data.name !== 'help' && !command.hidden)
            .map(command => ({
                name: `/${command.data.name}`,
                description: command.data.description || 'No description available'
            }))
            .sort((left, right) => left.name.localeCompare(right.name));

        // Pagination setup
        const itemsPerPage = 5;
        let currentPage = 0;
        const totalPages = Math.ceil(commands.length / itemsPerPage);

        // Create embed function
        const createEmbed = (page: number) => {
            const start = page * itemsPerPage;
            const end = start + itemsPerPage;
            const currentCommands = commands.slice(start, end);

            const commandList = currentCommands.map(cmd => 
                `**${cmd.name}**\n${cmd.description}\n`
            ).join('\n');

            return new EmbedBuilder()
                .setColor(0x0099FF)
                .setTitle('Command Help Menu')
                .setDescription(commandList.length > 0 ? `**Page ${page + 1}/${totalPages}**\n\n${commandList}` : 'No commands found.')
                .setFooter({ text: `${commands.length} total commands available` })
                .setTimestamp();
        };

        // Create buttons
        const getButtons = (page: number) => {
            return new ActionRowBuilder<ButtonBuilder>().addComponents(
                new ButtonBuilder()
                    .setCustomId('previous')
                    .setLabel('Previous')
                    .setStyle(ButtonStyle.Primary)
                    .setDisabled(page <= 0),
                
                new ButtonBuilder()
                    .setCustomId('next')
                    .setLabel('Next')
                    .setStyle(ButtonStyle.Primary)
                    .setDisabled(page >= totalPages - 1)
            );
        };

        // Send initial response
        const message = await interaction.editReply({
            embeds: [createEmbed(currentPage)],
            components: [getButtons(currentPage)]
        });

        // Only create collector if multiple pages exist
        if (totalPages > 1) {
            const collector = message.createMessageComponentCollector({
                componentType: ComponentType.Button,
                time: 60000
            });

            let updates = Promise.resolve();
            let ended = false;
            const enqueue = (operation: () => Promise<void>) => {
                updates = updates.then(operation);
            };

            collector.on('collect', (i: ButtonInteraction) => {
                if (i.user.id !== interaction.user.id) {
                    void observeDiscordTask(interaction, 'pagination.update_failed', () => i.reply({ content: 'These buttons are not for you!', flags: MessageFlags.Ephemeral }));
                    return;
                }

                let acknowledged = false;
                const acknowledgement = observeDiscordTask(interaction, 'pagination.update_failed', async () => {
                    await i.deferUpdate();
                    acknowledged = true;
                });
                enqueue(async () => {
                    await acknowledgement;
                    if (!acknowledged || ended || (i.customId !== 'next' && i.customId !== 'previous')) return;
                    const delta = i.customId === 'next' ? 1 : -1;
                    const page = Math.max(0, Math.min(totalPages - 1, currentPage + delta));
                    await observeDiscordTask(interaction, 'pagination.update_failed', async () => {
                        await interaction.editReply({ embeds: [createEmbed(page)], components: [getButtons(page)] });
                        currentPage = page;
                    });
                });
            });

            collector.on('end', () => {
                if (ended) return;
                ended = true;
                enqueue(() => observeDiscordTask(interaction, 'pagination.cleanup_failed', () => interaction.editReply({ components: [] }), true));
            });
        }
    }
};
