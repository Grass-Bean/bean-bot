import { Events, MessageFlags, Interaction, CacheType } from 'discord.js';
import { rateLimiter } from '../utility/ratelimit.js';
import { logger, runWithLogContext, getCommandOutcome, setCommandOutcome } from '../utility/logger.js';
import { reportError } from '../utility/errorHandler.js';
import { sendCommandErrorResponse } from '../utility/discordTask.js';
const log = logger.child({ component: 'commands' });

export default {
    name: Events.InteractionCreate,
    async execute(interaction: Interaction<CacheType>) {
        if (!interaction.isChatInputCommand()) return;

        return runWithLogContext({
            interactionId: interaction.id, command: interaction.commandName,
            guildId: interaction.guildId, channelId: interaction.channelId, userId: interaction.user.id
        }, async () => {
            const started = performance.now();

            const command = interaction.client.commands.get(interaction.commandName);

            log.debug('command.started', 'Command received.');
            try {
                const scope = interaction.client.commandScope;
                if (!scope || (scope.mode === 'guild' && interaction.guildId !== scope.guildId)) {
                    setCommandOutcome('rejected', 'out_of_scope');
                    await interaction.reply({ content: 'This command is not available here.', flags: MessageFlags.Ephemeral });
                    return;
                }
                if (!command) {
                    setCommandOutcome('failed', 'unknown_command');
                    log.error('command.missing', 'No registered command matched this interaction.');
                    await sendCommandErrorResponse(() => interaction.reply({
                        content: 'This command is no longer available. Please refresh your command list and try again.',
                        flags: MessageFlags.Ephemeral
                    }));
                    return;
                }
                if (command.cooldown) {
                    const key = `command:${interaction.user.id}:${interaction.commandName}` as const;
                    const timeLeft = rateLimiter.getTimeLeft(key);
                    if (timeLeft !== undefined) {
                        setCommandOutcome('rate-limited', 'cooldown');
                        log.debug('command.cooldown', 'Command is on cooldown.', { retryAfterMs: timeLeft });
                        await interaction.reply({
                            content: `Please wait ${(timeLeft / 1000).toFixed(2)} seconds before using this command again.`,
                            flags: MessageFlags.Ephemeral
                        });
                        return;
                    }
                    rateLimiter.setLimit(key, command.cooldown);
                }
                await command.execute(interaction);
            } catch (error) {
                setCommandOutcome('failed', 'execution_error');
                reportError(log, 'command.failed', 'Command execution failed.', error);
                try {
                    if (interaction.replied || interaction.deferred) {
                        await interaction.followUp({
                            content: 'There was an error while executing this command!',
                            flags: MessageFlags.Ephemeral
                        });
                    } else {
                        await interaction.reply({
                            content: 'There was an error while executing this command!',
                            flags: MessageFlags.Ephemeral
                        });
                    }
                } catch (responseError) {
                    reportError(log, 'command.error_response_failed', 'Could not send the command error response.', responseError);
                }
            } finally {
                log.info('command.completed', 'Command finished.', {
                    ...getCommandOutcome(), elapsedMs: Math.round(performance.now() - started)
                });
            }
        });
    },
};
