import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MessageFlags } from 'discord.js';
import interactionEvent from '../src/events/interactionCreate.js';
import readyEvent from '../src/events/ready.js';
import { setCommandOutcome } from '../src/utility/logger.js';

const interaction = (overrides: Record<string, unknown> = {}) => ({
    isChatInputCommand: vi.fn().mockReturnValue(true),
    commandName: 'play',
    id: 'interaction-a', guildId: 'guild-a', channelId: 'channel-a',
    user: { id: 'user-a' },
    replied: false,
    deferred: false,
    reply: vi.fn().mockResolvedValue(undefined),
    followUp: vi.fn().mockResolvedValue(undefined),
    ...overrides,
    client: { commandScope: { mode: 'global' }, commands: new Map(), ...(overrides.client as object ?? {}) }
}) as any;

describe('Discord event handlers', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    afterEach(() => vi.useRealTimers());

    it('ignores interactions that are not slash commands', async () => {
        const execute = vi.fn();
        const value = interaction({
            isChatInputCommand: vi.fn().mockReturnValue(false),
            client: { commands: new Map([['play', { execute }]]) }
        });
        await interactionEvent.execute(value);
        expect(execute).not.toHaveBeenCalled();
        expect(value.reply).not.toHaveBeenCalled();
    });

    it('acknowledges an unknown command once', async () => {
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
        const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const value = interaction();
        await interactionEvent.execute(value);
        expect(JSON.parse(error.mock.calls[0][0])).toMatchObject({ event: 'command.missing', command: 'play' });
        expect(value.reply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            content: expect.stringContaining('no longer available'), flags: MessageFlags.Ephemeral
        }));
    });

    it('does not attempt a second reply when acknowledging an unknown command fails', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const value = interaction({ reply: vi.fn().mockRejectedValue(new Error('Discord unavailable')) });
        await interactionEvent.execute(value);
        expect(value.reply).toHaveBeenCalledOnce();
        expect(value.followUp).not.toHaveBeenCalled();
    });

    it('limits overlapping invocations per user and command until the original cooldown expires', async () => {
        vi.useFakeTimers();
        let finishFirst!: () => void;
        const play = {
            cooldown: 2_000,
            execute: vi.fn().mockImplementationOnce(() => new Promise<void>(resolve => { finishFirst = resolve; }))
        };
        const connect = { cooldown: 2_000, execute: vi.fn() };
        const client = { commands: new Map([['cooldown-play', play], ['cooldown-connect', connect]]) };
        const first = interaction({ client, commandName: 'cooldown-play' });
        const repeat = interaction({ client, commandName: 'cooldown-play' });

        const pending = interactionEvent.execute(first);
        vi.advanceTimersByTime(766);
        await interactionEvent.execute(repeat);
        expect(play.execute).toHaveBeenCalledExactlyOnceWith(first);
        expect(repeat.reply).toHaveBeenCalledWith({
            content: expect.stringContaining('1.23 seconds'),
            flags: MessageFlags.Ephemeral
        });
        finishFirst();
        await pending;

        const otherUser = interaction({ client, commandName: 'cooldown-play', user: { id: 'user-b' } });
        const otherCommand = interaction({ client, commandName: 'cooldown-connect' });
        await interactionEvent.execute(otherUser);
        await interactionEvent.execute(otherCommand);
        expect(play.execute).toHaveBeenLastCalledWith(otherUser);
        expect(connect.execute).toHaveBeenCalledExactlyOnceWith(otherCommand);

        vi.advanceTimersByTime(1_234);
        const afterExpiry = interaction({ client, commandName: 'cooldown-play' });
        await interactionEvent.execute(afterExpiry);
        expect(play.execute).toHaveBeenLastCalledWith(afterExpiry);
        vi.runOnlyPendingTimers();
    });

    it('dispatches a registered command', async () => {
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
        const command = { execute: vi.fn().mockResolvedValue(undefined) };
        const value = interaction({ client: { commands: new Map([['play', command]]) } });
        await interactionEvent.execute(value);
        await interactionEvent.execute(value);
        expect(command.execute.mock.calls).toEqual([[value], [value]]);
    });

    it('rejects stale global commands outside the configured guild before dispatch', async () => {
        const execute = vi.fn();
        const client = { commands: new Map([['play', { execute }]]), commandScope: { mode: 'guild', guildId: 'guild-a' } };
        for (const guildId of ['guild-b', null]) {
            const value = interaction({ client, guildId });
            await interactionEvent.execute(value);
            expect(value.reply).toHaveBeenCalledWith(expect.objectContaining({ flags: MessageFlags.Ephemeral }));
        }
        expect(execute).not.toHaveBeenCalled();
        const allowed = interaction({ client, guildId: 'guild-a' });
        await interactionEvent.execute(allowed);
        expect(execute).toHaveBeenCalledExactlyOnceWith(allowed);
    });

    it('allows global commands in DMs and rejects a missing scope', async () => {
        const execute = vi.fn();
        const commands = new Map([['play', { execute }]]);
        const global = interaction({ client: { commands, commandScope: { mode: 'global' } }, guildId: null });
        await interactionEvent.execute(global);
        expect(execute).toHaveBeenCalledExactlyOnceWith(global);
        const unconfigured = interaction({ client: { commands, commandScope: undefined } });
        await interactionEvent.execute(unconfigured);
        expect(execute).toHaveBeenCalledOnce();
        expect(unconfigured.reply).toHaveBeenCalledWith(expect.objectContaining({ flags: MessageFlags.Ephemeral }));
    });

    it('reports command errors through reply or follow-up', async () => {
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const command = { execute: vi.fn().mockRejectedValue(new Error('failed')) };

        const fresh = interaction({ client: { commands: new Map([['play', command]]) } });
        await interactionEvent.execute(fresh);
        expect(fresh.reply).toHaveBeenCalledWith(expect.objectContaining({
            content: expect.stringContaining('error'),
            flags: MessageFlags.Ephemeral
        }));

        const acknowledged = interaction({
            client: { commands: new Map([['play', command]]) },
            deferred: true
        });
        await interactionEvent.execute(acknowledged);
        expect(acknowledged.followUp).toHaveBeenCalledWith(expect.objectContaining({
            content: expect.stringContaining('error')
        }));
    });

    it('logs the ready client identity', () => {
        const log = vi.spyOn(console, 'info').mockImplementation(() => undefined);
        readyEvent.execute({ user: { tag: 'Bean#0001' } } as any);
        expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({ event: 'bot.ready', botTag: 'Bean#0001' });
    });

    it('records handled command failures and validation rejections as their actual outcomes', async () => {
        const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
        for (const outcome of ['failed', 'rejected'] as const) {
            const command = { execute: vi.fn(async () => { setCommandOutcome(outcome, 'handled'); }) };
            await interactionEvent.execute(interaction({ client: { commands: new Map([['play', command]]) } }));
        }
        const records = info.mock.calls.map(([line]) => JSON.parse(line));
        expect(records).toEqual([
            expect.objectContaining({ event: 'command.completed', outcome: 'failed', reason: 'handled', interactionId: 'interaction-a', elapsedMs: expect.any(Number) }),
            expect.objectContaining({ event: 'command.completed', outcome: 'rejected', guildId: 'guild-a', userId: 'user-a' })
        ]);
    });

    it('preserves the original failure when the Discord error response also fails', async () => {
        const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
        const command = { execute: vi.fn().mockRejectedValue(new Error('original failure')) };
        await expect(interactionEvent.execute(interaction({
            client: { commands: new Map([['play', command]]) },
            reply: vi.fn().mockRejectedValue(new Error('Discord unavailable'))
        }))).resolves.toBeUndefined();
        expect(errors.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
            expect.objectContaining({ event: 'command.failed', error: expect.objectContaining({ message: 'original failure' }) }),
            expect.objectContaining({ event: 'command.error_response_failed', error: expect.objectContaining({ message: 'Discord unavailable' }) })
        ]);
        expect(info.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
            expect.objectContaining({ event: 'command.completed', outcome: 'failed' })
        ]);
    });
});
