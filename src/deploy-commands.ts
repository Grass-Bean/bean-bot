import { REST, Routes, RESTPostAPIChatInputApplicationCommandsJSONBody } from 'discord.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import 'dotenv/config';
import { loadCommands } from './commandLoader.js';
import type { BotCommand } from './commandTypes.js';
import type { CommandScope } from './commandScope.js';
import { logger } from './utility/logger.js';
import { reportError } from './utility/errorHandler.js';

export async function deployCommands(
    scope: CommandScope,
    loadedCommands?: readonly BotCommand[]
) {
    const { CLIENT_ID, DISCORD_TOKEN } = process.env;

    if (!CLIENT_ID || !DISCORD_TOKEN) {
        throw new Error('Missing CLIENT_ID or DISCORD_TOKEN');
    }

    const commandsDirectory = path.join(path.dirname(fileURLToPath(import.meta.url)), 'commands');
    const commandModules = loadedCommands ?? (await loadCommands(commandsDirectory))
        .map(({ command }) => command);
    const commands: RESTPostAPIChatInputApplicationCommandsJSONBody[] = commandModules
        .map(command => {
            const data = command.data.toJSON();
            if (scope.mode === 'global') return data;
            // Discord accepts interaction/installation contexts only for global commands.
            const { contexts: _contexts, integration_types: _integrationTypes, ...guildData } = data;
            return guildData;
        });

    const rest = new REST().setToken(DISCORD_TOKEN);
    
    const started = performance.now();
    const context = { component: 'deployment', count: commands.length, deploymentScope: scope.mode };
    try {
        logger.info('commands.deploy_started', 'Refreshing application commands.', context);
        await rest.put(
            scope.mode === 'guild' ? Routes.applicationGuildCommands(CLIENT_ID, scope.guildId) : Routes.applicationCommands(CLIENT_ID),
            { body: commands },
        );  

        logger.info('commands.deploy_completed', 'Application commands refreshed.', { ...context, elapsedMs: Math.round(performance.now() - started) });
    } catch (error) {
        reportError(logger, 'commands.deploy_failed', 'Application command deployment failed; startup cannot continue.', error, { ...context, elapsedMs: Math.round(performance.now() - started) });
        throw error;
    }
}
