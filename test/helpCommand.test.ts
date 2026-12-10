import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MessageFlags, SlashCommandBuilder } from 'discord.js';
import helpCommand from '../src/commands/utility/help.js';

const command = (name: string, hidden = false) => ({
    data: new SlashCommandBuilder().setName(name).setDescription(`${name} command`),
    hidden,
    execute: vi.fn()
});

const interaction = (commands: unknown[] = []) => ({
    user: { id: 'owner' },
    client: { commands: new Map(commands.map((value: any) => [value.data.name, value])) },
    deferReply: vi.fn().mockResolvedValue(undefined),
    editReply: vi.fn().mockResolvedValue({})
}) as any;

describe('/help', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('renders the no-command state without a collector', async () => {
        const commandInteraction = interaction();
        await helpCommand.execute(commandInteraction);

        expect(commandInteraction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
        const payload = commandInteraction.editReply.mock.calls[0][0];
        expect(payload.embeds[0].toJSON().description).toBe('No commands found.');
        expect(payload.components[0].toJSON().components.every((button: any) => button.disabled)).toBe(true);
    });

    it('loads visible commands, paginates, checks ownership, and clears controls', async () => {
        const collector = new EventEmitter();
        const commandInteraction = interaction([
            ...Array.from({ length: 6 }, (_, index) => command(`command-${index}`)),
            command('hidden', true),
            command('help')
        ]);
        commandInteraction.editReply.mockResolvedValue({
            createMessageComponentCollector: vi.fn().mockReturnValue(collector)
        });

        await helpCommand.execute(commandInteraction);
        const first = commandInteraction.editReply.mock.calls[0][0].embeds[0].toJSON();
        expect(first.description).toContain('Page 1/2');
        expect(first.footer.text).toBe('6 total commands available');

        const stranger = {
            user: { id: 'stranger' }, customId: 'next',
            reply: vi.fn().mockResolvedValue(undefined), update: vi.fn()
        };
        collector.emit('collect', stranger);
        await vi.waitFor(() => expect(stranger.reply).toHaveBeenCalledWith(expect.objectContaining({
            content: 'These buttons are not for you!'
        })));
        expect(stranger.update).not.toHaveBeenCalled();

        const owner = {
            user: { id: 'owner' }, customId: 'next',
            reply: vi.fn(), deferUpdate: vi.fn().mockResolvedValue(undefined)
        };
        collector.emit('collect', owner);
        await vi.waitFor(() => expect(commandInteraction.editReply).toHaveBeenCalledTimes(2));
        expect(owner.deferUpdate).toHaveBeenCalledOnce();
        expect(commandInteraction.editReply.mock.calls[1][0].embeds[0].toJSON().description).toContain('Page 2/2');

        collector.emit('end');
        await vi.waitFor(() => expect(commandInteraction.editReply).toHaveBeenCalledWith({ components: [] }));
    });

    it('keeps rapid clicks on a valid page at the last boundary', async () => {
        const collector = new EventEmitter();
        const commandInteraction = interaction(Array.from({ length: 6 }, (_, index) => command(`command-${index}`)));
        commandInteraction.editReply.mockResolvedValue({ createMessageComponentCollector: () => collector });
        await helpCommand.execute(commandInteraction);
        const first = { user: { id: 'owner' }, customId: 'next', deferUpdate: vi.fn().mockResolvedValue(undefined) };
        const second = { user: { id: 'owner' }, customId: 'next', deferUpdate: vi.fn().mockResolvedValue(undefined) };
        collector.emit('collect', first);
        collector.emit('collect', second);
        await vi.waitFor(() => expect(commandInteraction.editReply).toHaveBeenCalledTimes(3));
        const last = commandInteraction.editReply.mock.calls[2][0];
        expect(last.embeds[0].toJSON().description).toContain('Page 2/2');
        expect(last.components[0].toJSON().components.map((button: any) => button.disabled)).toEqual([false, true]);
        const previous = () => ({ user: { id: 'owner' }, customId: 'previous', deferUpdate: vi.fn().mockResolvedValue(undefined) });
        collector.emit('collect', previous());
        collector.emit('collect', previous());
        await vi.waitFor(() => expect(commandInteraction.editReply).toHaveBeenCalledTimes(5));
        const initial = commandInteraction.editReply.mock.calls[4][0];
        expect(initial.embeds[0].toJSON().description).toContain('Page 1/2');
        expect(initial.components[0].toJSON().components.map((button: any) => button.disabled)).toEqual([true, false]);
    });

    it('waits for an in-flight edit before removing controls and skips queued edits after end', async () => {
        const collector = new EventEmitter();
        const commandInteraction = interaction(Array.from({ length: 6 }, (_, index) => command(`command-${index}`)));
        commandInteraction.editReply.mockResolvedValueOnce({ createMessageComponentCollector: () => collector });
        let finishEdit!: () => void;
        commandInteraction.editReply.mockImplementationOnce(() => new Promise<void>(resolve => { finishEdit = resolve; }));
        await helpCommand.execute(commandInteraction);
        const click = () => ({ user: { id: 'owner' }, customId: 'next', deferUpdate: vi.fn().mockResolvedValue(undefined) });
        const first = click();
        const second = click();
        collector.emit('collect', first);
        await vi.waitFor(() => expect(commandInteraction.editReply).toHaveBeenCalledTimes(2));
        collector.emit('collect', second);
        collector.emit('end');
        expect(first.deferUpdate).toHaveBeenCalledOnce();
        expect(second.deferUpdate).toHaveBeenCalledOnce();
        expect(commandInteraction.editReply).toHaveBeenCalledTimes(2);
        finishEdit();
        await vi.waitFor(() => expect(commandInteraction.editReply).toHaveBeenCalledTimes(3));
        expect(commandInteraction.editReply.mock.calls[2][0]).toEqual({ components: [] });
    });

    it('acknowledges rapid clicks promptly and serializes their message edits', async () => {
        const collector = new EventEmitter();
        const commandInteraction = interaction(Array.from({ length: 11 }, (_, index) => command(`command-${index}`)));
        commandInteraction.editReply.mockResolvedValueOnce({ createMessageComponentCollector: () => collector });
        let finishEdit!: () => void;
        commandInteraction.editReply.mockImplementationOnce(() => new Promise<void>(resolve => { finishEdit = resolve; }));
        await helpCommand.execute(commandInteraction);
        const click = () => ({ user: { id: 'owner' }, customId: 'next', deferUpdate: vi.fn().mockResolvedValue(undefined) });
        const first = click();
        const second = click();
        collector.emit('collect', first);
        collector.emit('collect', second);
        await vi.waitFor(() => expect(commandInteraction.editReply).toHaveBeenCalledTimes(2));
        expect(first.deferUpdate).toHaveBeenCalledOnce();
        expect(second.deferUpdate).toHaveBeenCalledOnce();
        expect(commandInteraction.editReply.mock.calls[1][0].embeds[0].toJSON().description).toContain('Page 2/3');
        finishEdit();
        await vi.waitFor(() => expect(commandInteraction.editReply).toHaveBeenCalledTimes(3));
        expect(commandInteraction.editReply.mock.calls[2][0].embeds[0].toJSON().description).toContain('Page 3/3');
    });

    it.each([{ code: 10008, logged: false }, { code: 50_000, logged: true }])('handles cleanup error $code', async ({ code, logged }) => {
        const collector = new EventEmitter();
        const commandInteraction = interaction(
            Array.from({ length: 6 }, (_, index) => command(`command-${index}`))
        );
        commandInteraction.editReply.mockResolvedValueOnce({
            createMessageComponentCollector: vi.fn().mockReturnValue(collector)
        });
        await helpCommand.execute(commandInteraction);

        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        commandInteraction.editReply.mockRejectedValueOnce({ code });
        collector.emit('end');
        await vi.waitFor(() => expect(commandInteraction.editReply).toHaveBeenCalledTimes(2));
        if (logged) await vi.waitFor(() => expect(errorSpy).toHaveBeenCalledOnce());
        else expect(errorSpy).not.toHaveBeenCalled();
    });
});
