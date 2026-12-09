import type { Client } from 'discord.js';
import { logger, sanitizeLogValue, type LogFields, type Logger } from './logger.js';

/** Send an error through the logger with its context and diagnostic redaction. */
export function reportError(
    log: Logger,
    event: string,
    message: string,
    error: unknown,
    fields: LogFields = {},
    level: 'error' | 'warn' | 'info' = 'error'
): void {
    log[level](event, message, { ...fields, error });
}

export function sanitizeErrorMessage(message: string): string {
    return sanitizeLogValue(message.replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]+/g, ' ').trim(), 500);
}

const log = logger.child({ component: 'runtime' }, { inheritContext: false });

export function logUnhandledRejection(reason: unknown): void {
    reportError(log, 'process.unhandled_rejection', 'Unhandled rejection; process remains running.', reason);
}

export function logUncaughtException(error: unknown): void {
    reportError(log, 'process.uncaught_exception', 'Uncaught exception; process remains running.', error);
}

export function attachClientLogging(client: Client): void {
    client.on('error', error => reportError(log, 'discord.client_error', 'Discord client error.', error));
    client.on('warn', warning => log.warn('discord.client_warning', 'Discord client warning.', { warning }));
    client.on('shardError', (error, shardId) => reportError(log, 'discord.shard_error', 'Discord shard error.', error, { shardId }));
    client.on('shardDisconnect', (event, shardId) => log.warn('discord.shard_disconnected', 'Discord shard disconnected.', { shardId, closeCode: event.code }));
    client.on('shardReconnecting', shardId => log.info('discord.shard_reconnecting', 'Discord shard reconnecting.', { shardId }));
    client.on('shardResume', (shardId, replayedEvents) => log.info('discord.shard_resumed', 'Discord shard resumed.', { shardId, replayedEvents }));
    client.on('shardReady', shardId => log.info('discord.shard_ready', 'Discord shard ready.', { shardId }));
}
