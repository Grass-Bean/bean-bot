import { logger } from './utility/logger.js';
import { attachClientLogging, logUnhandledRejection, logUncaughtException, reportError } from './utility/errorHandler.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client, Collection, GatewayIntentBits } from 'discord.js';
import 'dotenv/config';
import { loadCommands } from './commandLoader.js';
import { deployCommands } from './deploy-commands.js';
import { parseCommandScope } from './commandScope.js';
import { WorkerLifecycle } from './workerLifecycle.js';
import { guildAudioSessionManager } from './audio/GuildAudioSessionManager.js';
import { ytDlpProcessManager } from './audio/YtDlpProcessManager.js';
const { DISCORD_TOKEN } = process.env;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.GuildVoiceStates
    ]
});
attachClientLogging(client);
const lifecycle = new WorkerLifecycle(async () => {
    guildAudioSessionManager.shutdown();
    client.destroy();
    await ytDlpProcessManager.shutdown();
});
client.on('clientReady', () => lifecycle.markReady());
client.on('shardDisconnect', () => lifecycle.markUnready());
client.on('shardResume', () => lifecycle.markReady());
process.on('unhandledRejection', reason => { logUnhandledRejection(reason); lifecycle.fatal(); });
process.on('uncaughtException', error => { logUncaughtException(error); lifecycle.fatal(); });
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
        logger.info('bot.stopping', 'Worker shutdown requested.', { signal });
        void lifecycle.shutdown();
    });
}

client.commands = new Collection();

const foldersPath = path.join(__dirname, 'commands');
(async () => {
    const started = performance.now();
    logger.info('bot.starting', 'Bot startup started.', { nodeVersion: process.version });
    if (!DISCORD_TOKEN) {
        throw new Error('Missing DISCORD_TOKEN in .env file');
    }
    const scope = parseCommandScope(process.env);
    client.commandScope = scope;
    const loadedCommands = await loadCommands(foldersPath);
    if (lifecycle.stopping) return;
    for (const { command } of loadedCommands) {
        client.commands.set(command.data.name, command);
    }

    // Deploy commands to Discord
    await deployCommands(
        scope,
        loadedCommands.map(({ command }) => command)
    );
    if (lifecycle.stopping) return;

    const eventsPath = path.join(__dirname, 'events');
    const eventFiles = fs.readdirSync(eventsPath).filter(file => file.endsWith('.js') || file.endsWith('.ts'));

    // Load interaction event handler
    for (const file of eventFiles) {
        const filePath = path.join(eventsPath, file);
        
        const eventModule = await import(pathToFileURL(filePath).href);
        if (lifecycle.stopping) return;
        const event = eventModule.default;

        const execute = (...args: unknown[]) => {
            if (lifecycle.stopping) return;
            void Promise.resolve().then(() => event.execute(...args)).catch(error => {
                reportError(logger, 'discord.event_failed', 'Discord event handler failed.', error, { eventName: event.name });
            });
        };
        if (event.once) client.once(event.name, execute);
        else client.on(event.name, execute);
    }

    // Login after loading everything
    await client.login(DISCORD_TOKEN);
    logger.info('bot.login_completed', 'Discord login completed.', { elapsedMs: Math.round(performance.now() - started) });
})().catch(error => {
    if (lifecycle.stopping) return;
    reportError(logger, 'bot.startup_failed', 'Bot startup failed; worker will exit.', error);
    lifecycle.fatal();
});
