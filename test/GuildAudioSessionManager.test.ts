import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { joinMock, playerFactoryMock, entersStateMock } = vi.hoisted(() => ({
    joinMock: vi.fn(),
    playerFactoryMock: vi.fn(),
    entersStateMock: vi.fn()
}));

vi.mock('@discordjs/voice', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@discordjs/voice')>();
    return {
        ...actual,
        joinVoiceChannel: joinMock,
        createAudioPlayer: playerFactoryMock,
        entersState: entersStateMock
    };
});

import {
    AudioPlayerStatus,
    VoiceConnectionDisconnectReason,
    VoiceConnectionStatus
} from '@discordjs/voice';
import {
    guildAudioSessionManager,
    GuildAudioSessionManager,
    type GuildAudioSessionManagerOptions,
    VoiceConnectionRateLimitError
} from '../src/audio/GuildAudioSessionManager.js';
import { VoiceRecoveryPolicy } from '../src/audio/VoiceRecoveryPolicy.js';
import { trackResolver } from '../src/audio/TrackResolver.js';
import connectCommand from '../src/commands/audio/connect.js';
import playCommand from '../src/commands/audio/play.js';
import { AudioResourceManager, reportResourceFailure } from '../src/audio/AudioResourceManager.js';
import { runWithLogContext } from '../src/utility/logger.js';
import { RateLimit } from '../src/utility/ratelimit.js';
import type { AutoplayTrackResolver } from '../src/audio/AutoplayCoordinator.js';
import { AutoplayCoordinator } from '../src/audio/AutoplayCoordinator.js';
import type { AudioMetadata, BeanAudioResource, TrackMetadata } from '../src/audio/types.js';

type FakeConnection = EventEmitter & {
    state: any;
    joinConfig: { channelId: string };
    subscribe: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
    rejoin: ReturnType<typeof vi.fn>;
    configureNetworking: ReturnType<typeof vi.fn>;
};

type FakePlayer = EventEmitter & {
    state: { status: string };
    play: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
};

const createConnection = (
    status: string = VoiceConnectionStatus.Ready,
    channelId = 'voice-a'
): FakeConnection => {
    const connection = new EventEmitter() as FakeConnection;
    connection.state = {
        status,
        networking: new EventEmitter()
    };
    connection.joinConfig = { channelId };
    connection.subscribe = vi.fn();
    connection.rejoin = vi.fn().mockReturnValue(true);
    connection.configureNetworking = vi.fn(() => {
        const oldState = connection.state;
        const networking = Object.assign(new EventEmitter(), { destroy: vi.fn() });
        oldState.networking?.destroy?.();
        connection.state = { status: VoiceConnectionStatus.Connecting, networking };
        connection.emit('stateChange', oldState, connection.state);
        return networking;
    });
    connection.destroy = vi.fn(() => {
        const oldState = connection.state;
        connection.state = { status: VoiceConnectionStatus.Destroyed };
        connection.emit('stateChange', oldState, connection.state);
    });
    return connection;
};

const createPlayer = (): FakePlayer => {
    const player = new EventEmitter() as FakePlayer;
    player.state = { status: AudioPlayerStatus.Idle };
    player.play = vi.fn((resource: BeanAudioResource) => {
        const previous = player.state;
        player.state = { status: AudioPlayerStatus.Playing };
        player.emit('stateChange', previous, { status: AudioPlayerStatus.Playing, resource });
        return resource;
    });
    player.stop = vi.fn().mockReturnValue(true);
    return player;
};

const makeTrack = (id: string, duration?: number): TrackMetadata => ({
    kind: 'track',
    id,
    title: `Track ${id}`,
    url: `https://youtube.com/watch?v=${id}`,
    duration,
    thumbnail: `https://img.youtube.com/${id}.jpg`,
    requestedBy: 'user-a'
});

const makeResource = (metadata: TrackMetadata | { kind: 'elevator'; id: 'elevator'; title: string }) => ({
    metadata,
    playbackDuration: 0,
    playStream: new PassThrough()
}) as unknown as BeanAudioResource;

const createResources = () => {
    const released = new WeakSet<object>();
    return {
        createTrackResource: vi.fn((track: TrackMetadata) => makeResource(track)),
        createElevatorResource: vi.fn(() => makeResource({
            kind: 'elevator', id: 'elevator', title: 'Elevator Music'
        })),
        release: vi.fn((resource?: BeanAudioResource) => {
            if (resource) released.add(resource);
        }),
        isReleased: vi.fn((resource: BeanAudioResource) => released.has(resource))
    };
};

const flushTransitions = async () => {
    for (let index = 0; index < 10; index++) await Promise.resolve();
};

describe('GuildAudioSessionManager', () => {
    let connection: FakeConnection;
    let player: FakePlayer;
    let resources: ReturnType<typeof createResources>;
    let manager: GuildAudioSessionManager;

    const createManager = (options: GuildAudioSessionManagerOptions = {}) => (
        new GuildAudioSessionManager({
            resources: resources as unknown as AudioResourceManager,
            rateLimiter: new RateLimit(),
            ...options
        })
    );

    beforeEach(() => {
        vi.clearAllMocks();
        connection = createConnection();
        player = createPlayer();
        resources = createResources();
        joinMock.mockReturnValue(connection);
        playerFactoryMock.mockReturnValue(player);
        entersStateMock.mockImplementation(async (target) => target);
        manager = createManager();
    });

    afterEach(() => {
        manager.disconnect('guild-a');
        vi.useRealTimers();
    });

    it('creates, subscribes, exposes, reuses, and disconnects a ready session', async () => {
        expect(await manager.connect('guild-a', 'voice-a', {} as any)).toBe(connection);
        expect(joinMock).toHaveBeenCalledWith(expect.objectContaining({
            guildId: 'guild-a', channelId: 'voice-a', selfDeaf: true, selfMute: false
        }));
        expect(connection.subscribe).toHaveBeenCalledWith(player);
        expect(manager.getActiveChannelId('guild-a')).toBe('voice-a');

        expect(await manager.connect('guild-a', 'voice-a', {} as any)).toBe(connection);
        expect(joinMock).toHaveBeenCalledTimes(1);
        await expect(manager.connect('guild-a', 'voice-b', {} as any)).rejects.toThrow(
            'Audio is already active in voice channel voice-a.'
        );

        expect(manager.disconnect('guild-a')).toBe(true);
        expect(connection.destroy).toHaveBeenCalledOnce();
        expect(manager.disconnect('guild-a')).toBe(false);
        expect(manager.getActiveChannelId('guild-a')).toBeUndefined();
    });

    it('releases active and preloaded resources and cancels timers on disconnect', async () => {
        vi.useFakeTimers();
        await manager.connect('guild-a', 'voice-a', {} as any);
        manager.enqueue('guild-a', makeTrack('one'), null);
        await flushTransitions();
        const current = resources.createTrackResource.mock.results[0]!.value;
        manager.enqueue('guild-a', makeTrack('two'), null);
        await flushTransitions();
        const preload = resources.createTrackResource.mock.results[1]!.value;

        expect(manager.disconnect('guild-a')).toBe(true);

        expect(player.stop).toHaveBeenCalledWith(true);
        expect(resources.release).toHaveBeenCalledWith(current);
        expect(resources.release).toHaveBeenCalledWith(preload);
        expect(vi.getTimerCount()).toBe(0);

        player.emit(AudioPlayerStatus.Idle);
        await vi.runAllTimersAsync();
        await flushTransitions();
        expect(resources.createElevatorResource).not.toHaveBeenCalled();
    });

    it('shuts down sessions and refuses new connections', async () => {
        await manager.connect('guild-a', 'voice-a', {} as any);
        manager.enqueue('guild-a', makeTrack('one'), null);
        await flushTransitions();
        const current = resources.createTrackResource.mock.results[0]!.value;
        manager.shutdown();
        expect(resources.release).toHaveBeenCalledWith(current);
        expect(connection.destroy).toHaveBeenCalledOnce();
        await expect(manager.connect('guild-b', 'voice-b', {} as any)).rejects.toThrow('shutting down');
    });

    it('encodes and releases fallback audio after the queue is exhausted', async () => {
        const realResources = new AudioResourceManager();
        vi.spyOn(realResources, 'createTrackResource').mockImplementation(track => makeResource(track));
        manager = createManager({ resources: realResources });
        await manager.connect('guild-a', 'voice-a', {} as any);
        manager.enqueue('guild-a', makeTrack('one'), null);
        await flushTransitions();

        player.emit(AudioPlayerStatus.Idle);
        await flushTransitions();
        const fallback = player.play.mock.calls.at(-1)?.[0] as BeanAudioResource;
        expect(fallback.metadata.kind).toBe('elevator');
        await once(fallback.playStream, 'readable');
        const packet = fallback.playStream.read();
        expect(Buffer.isBuffer(packet) && packet.length > 0).toBe(true);

        manager.disconnect('guild-a');
        expect(realResources.isReleased(fallback)).toBe(true);
        expect(fallback.playStream.destroyed).toBe(true);
    });

    it('waits for a connecting session and destroys it when readiness fails', async () => {
        connection = createConnection(VoiceConnectionStatus.Connecting);
        joinMock.mockReturnValue(connection);
        entersStateMock.mockRejectedValueOnce(new Error('not ready'));

        await expect(manager.connect('guild-a', 'voice-a', {} as any)).rejects.toThrow('not ready');
        expect(entersStateMock).toHaveBeenCalledWith(connection, VoiceConnectionStatus.Ready, 15_000);
        expect(connection.destroy).toHaveBeenCalled();
        expect(manager.getActiveChannelId('guild-a')).toBeUndefined();
    });

    it('leaves a reused connecting session intact when its readiness check fails', async () => {
        connection = createConnection(VoiceConnectionStatus.Connecting);
        joinMock.mockReturnValue(connection);
        entersStateMock.mockResolvedValueOnce(connection);
        await manager.connect('guild-a', 'voice-a', {} as any);

        connection.state = {
            status: VoiceConnectionStatus.Connecting,
            networking: connection.state.networking
        };
        entersStateMock.mockRejectedValueOnce(new Error('reconnect failed'));

        await expect(manager.connect('guild-a', 'voice-a', {} as any)).rejects.toThrow(
            'reconnect failed'
        );
        expect(connection.destroy).not.toHaveBeenCalled();
        expect(manager.getActiveChannelId('guild-a')).toBe('voice-a');
    });

    it('synchronizes a moved voice channel from the connection join config', async () => {
        await manager.connect('guild-a', 'voice-a', {} as any);
        connection.joinConfig.channelId = 'voice-moved';
        expect(manager.getActiveChannelId('guild-a')).toBe('voice-moved');
    });

    it('starts the first track, queues later tracks, and preloads the next item', async () => {
        const channel = { send: vi.fn().mockResolvedValue(undefined) } as any;
        await manager.connect('guild-a', 'voice-a', {} as any);

        expect(manager.enqueue('guild-a', makeTrack('one'), channel)).toEqual({
            accepted: true, startsImmediately: true, position: 0
        });
        await flushTransitions();
        expect(player.play).toHaveBeenCalledWith(expect.objectContaining({
            metadata: expect.objectContaining({ id: 'one' })
        }));
        const nowPlaying = channel.send.mock.calls[0][0].embeds[0].toJSON();
        expect(nowPlaying.author.name).toBe('♫ Now playing');
        expect(nowPlaying.color).toBe(0x57f287);
        expect(nowPlaying.title).toBe('Track one');
        expect(nowPlaying.image?.url).toBe('https://img.youtube.com/one.jpg');
        expect(nowPlaying.thumbnail).toBeUndefined();

        expect(manager.enqueue('guild-a', makeTrack('two'), channel)).toEqual({
            accepted: true, startsImmediately: false, position: 1
        });
        await flushTransitions();
        expect(resources.createTrackResource).toHaveBeenCalledWith(makeTrack('two'), expect.objectContaining({ guildId: 'guild-a', phase: 'preload' }));
        expect(manager.getSnapshot('guild-a')).toEqual({
            current: makeTrack('one'),
            pending: [makeTrack('two')]
        });
        expect(manager.skip('guild-a')).toBe(true);
    });

    it('advances on idle using the preload, then starts elevator music', async () => {
        await manager.connect('guild-a', 'voice-a', {} as any);
        manager.enqueue('guild-a', makeTrack('one'), null);
        await flushTransitions();
        manager.enqueue('guild-a', makeTrack('two'), null);
        await flushTransitions();
        const preloaded = resources.createTrackResource.mock.results.at(-1)!.value;

        player.emit(AudioPlayerStatus.Idle);
        await flushTransitions();
        expect(resources.release).toHaveBeenCalledWith(expect.objectContaining({
            metadata: expect.objectContaining({ id: 'one' })
        }));
        expect(player.play).toHaveBeenLastCalledWith(preloaded);
        expect(resources.createTrackResource).toHaveBeenCalledTimes(2);

        player.emit(AudioPlayerStatus.Idle);
        await flushTransitions();
        expect(resources.createElevatorResource).toHaveBeenCalled();
        expect(player.play).toHaveBeenLastCalledWith(expect.objectContaining({
            metadata: expect.objectContaining({ kind: 'elevator' })
        }));
    });

    it('autoplays a related track when an enabled queue becomes empty', async () => {
        const related = { ...makeTrack('related'), autoplay: true };
        const autoplayResolver = {
            resolveAutoplayCandidates: vi.fn().mockResolvedValue([related])
        };
        manager = createManager({
            autoplayResolver: autoplayResolver as AutoplayTrackResolver
        });
        await manager.connect('guild-a', 'voice-a', {} as any);
        expect(manager.isAutoplayEnabled('guild-a')).toBe(false);

        const seed = makeTrack('seed');
        manager.enqueue('guild-a', seed, null);
        await flushTransitions();
        expect(manager.setAutoplay('guild-a', true)).toBe(true);
        expect(manager.isAutoplayEnabled('guild-a')).toBe(true);

        player.emit(AudioPlayerStatus.Idle);
        await flushTransitions();

        expect(autoplayResolver.resolveAutoplayCandidates).toHaveBeenCalledWith(
            seed,
            50,
            expect.any(AbortSignal)
        );
        expect(player.play).toHaveBeenLastCalledWith(expect.objectContaining({ metadata: related }));
        expect(resources.createElevatorResource).not.toHaveBeenCalled();
    });

    it('switches elevator music to autoplay as soon as autoplay is enabled', async () => {
        const related = { ...makeTrack('related'), autoplay: true };
        const autoplayResolver = {
            resolveAutoplayCandidates: vi.fn().mockResolvedValue([related])
        };
        manager = createManager({
            autoplayResolver: autoplayResolver as AutoplayTrackResolver
        });
        await manager.connect('guild-a', 'voice-a', {} as any);
        manager.enqueue('guild-a', makeTrack('seed'), null);
        await flushTransitions();
        player.emit(AudioPlayerStatus.Idle);
        await flushTransitions();
        expect(player.play).toHaveBeenLastCalledWith(expect.objectContaining({
            metadata: expect.objectContaining({ kind: 'elevator' })
        }));

        manager.setAutoplay('guild-a', true);
        await flushTransitions();

        expect(player.stop).toHaveBeenCalled();
        expect(resources.release).toHaveBeenCalledWith(expect.objectContaining({
            metadata: expect.objectContaining({ kind: 'elevator' })
        }));
        expect(player.play).toHaveBeenLastCalledWith(expect.objectContaining({ metadata: related }));
    });

    it('preserves the inactivity deadline when autoplay has no playback history', async () => {
        vi.useFakeTimers();
        const autoplayResolver = {
            resolveAutoplayCandidates: vi.fn().mockResolvedValue([])
        };
        manager = createManager({
            autoplayResolver: autoplayResolver as AutoplayTrackResolver,
            inactivityTimeoutMs: 20,
            emptySessionTimeoutMs: 10
        });
        await manager.connect('guild-a', 'voice-a', {} as any);

        manager.setAutoplay('guild-a', true);
        await flushTransitions();
        await vi.advanceTimersByTimeAsync(10);
        player.emit(AudioPlayerStatus.Idle);
        await flushTransitions();
        await vi.advanceTimersByTimeAsync(10);

        expect(autoplayResolver.resolveAutoplayCandidates).not.toHaveBeenCalled();
        expect(manager.getActiveChannelId('guild-a')).toBeUndefined();
    });

    it('looks up only the last played YouTube track when autoplay is enabled', async () => {
        const first = makeTrack('first');
        const second = makeTrack('second');
        const related = { ...makeTrack('related'), autoplay: true };
        const autoplayResolver = {
            resolveAutoplayCandidates: vi.fn()
                .mockResolvedValueOnce([first, second, related])
                .mockResolvedValue([])
        };
        manager = createManager({
            autoplayResolver: autoplayResolver as AutoplayTrackResolver
        });
        await manager.connect('guild-a', 'voice-a', {} as any);
        manager.enqueue('guild-a', first, null);
        manager.enqueue('guild-a', second, null);
        await flushTransitions();
        player.emit(AudioPlayerStatus.Idle);
        await flushTransitions();
        manager.setAutoplay('guild-a', true);
        player.emit(AudioPlayerStatus.Idle);
        await flushTransitions();

        expect(autoplayResolver.resolveAutoplayCandidates.mock.calls.map(call => call[0].id))
            .toEqual(['second', 'related']);
        expect(player.play).toHaveBeenLastCalledWith(expect.objectContaining({ metadata: related }));
    });

    it('advances the YouTube autoplay seed after each recommendation plays', async () => {
        const first = makeTrack('first');
        const second = makeTrack('second');
        const autoplayOne = { ...makeTrack('autoplay-one'), autoplay: true };
        const autoplayTwo = { ...makeTrack('autoplay-two'), autoplay: true };
        const autoplayResolver = {
            resolveAutoplayCandidates: vi.fn().mockImplementation((seed: TrackMetadata) => {
                if (seed.id === 'second') return Promise.resolve([autoplayOne]);
                if (seed.id === 'autoplay-one') return Promise.resolve([autoplayTwo]);
                return Promise.resolve([]);
            })
        };
        manager = createManager({
            autoplayResolver: autoplayResolver as AutoplayTrackResolver
        });
        await manager.connect('guild-a', 'voice-a', {} as any);
        manager.enqueue('guild-a', first, null);
        manager.enqueue('guild-a', second, null);
        await flushTransitions();
        player.emit(AudioPlayerStatus.Idle);
        await flushTransitions();
        manager.setAutoplay('guild-a', true);
        player.emit(AudioPlayerStatus.Idle);
        await flushTransitions();
        expect(player.play).toHaveBeenLastCalledWith(expect.objectContaining({
            metadata: autoplayOne
        }));

        player.emit(AudioPlayerStatus.Idle);
        await flushTransitions();

        expect(autoplayResolver.resolveAutoplayCandidates.mock.calls.map(call => call[0].id))
            .toEqual(['second', 'autoplay-one', 'autoplay-two']);
        expect(player.play).toHaveBeenLastCalledWith(expect.objectContaining({
            metadata: autoplayTwo
        }));
    });

    it('keeps the last YouTube seed when a later Instagram clip plays', async () => {
        const youtube = makeTrack('youtube');
        const clip = { ...makeTrack('clip'), url: 'https://instagram.com/reel/clip' };
        const related = { ...makeTrack('related'), autoplay: true };
        const autoplayResolver = { resolveAutoplayCandidates: vi.fn().mockResolvedValue([related]) };
        manager = createManager({ autoplayResolver });
        await manager.connect('guild-a', 'voice-a', {} as any);
        manager.enqueue('guild-a', youtube, null);
        manager.enqueue('guild-a', clip, null);
        await flushTransitions();
        player.emit(AudioPlayerStatus.Idle);
        await flushTransitions();
        manager.setAutoplay('guild-a', true);
        player.emit(AudioPlayerStatus.Idle);
        await flushTransitions();
        expect(autoplayResolver.resolveAutoplayCandidates.mock.calls[0]![0]).toEqual(youtube);
        expect(player.play).toHaveBeenLastCalledWith(expect.objectContaining({ metadata: related }));
    });

    it('returns to elevator music when every recommendation is excluded', async () => {
        const seed = makeTrack('seed');
        const autoplayResolver = { resolveAutoplayCandidates: vi.fn().mockResolvedValue([seed]) };
        manager = createManager({ autoplayResolver });
        await manager.connect('guild-a', 'voice-a', {} as any);
        manager.enqueue('guild-a', seed, null);
        await flushTransitions();
        manager.setAutoplay('guild-a', true);
        player.emit(AudioPlayerStatus.Idle);
        await flushTransitions();
        expect(player.play).toHaveBeenLastCalledWith(expect.objectContaining({
            metadata: expect.objectContaining({ kind: 'elevator' })
        }));
    });

    it.each(['empty', 'excluded', 'lookup failure', 'resource failure'])(
        'disconnects on the original inactivity deadline across elevator loops after autoplay %s',
        async (outcome) => {
            vi.useFakeTimers();
            vi.spyOn(console, 'error').mockImplementation(() => undefined);
            const seed = makeTrack('seed');
            const related = { ...makeTrack('related'), autoplay: true };
            const autoplayResolver = {
                resolveAutoplayCandidates: outcome === 'lookup failure'
                    ? vi.fn().mockRejectedValue(new Error('lookup failed'))
                    : vi.fn().mockResolvedValue(outcome === 'excluded' ? [seed]
                        : outcome === 'resource failure' ? [related] : [])
            };
            manager = createManager({ autoplayResolver, inactivityTimeoutMs: 30 });
            const channel = { send: vi.fn().mockResolvedValue(undefined) } as any;
            await manager.connect('guild-a', 'voice-a', {} as any);
            manager.enqueue('guild-a', seed, channel);
            await flushTransitions();
            if (outcome === 'resource failure') {
                resources.createTrackResource.mockImplementation(() => { throw new Error('resource failed'); });
            }
            manager.setAutoplay('guild-a', true);
            player.emit(AudioPlayerStatus.Idle);
            await flushTransitions();

            for (let loop = 0; loop < 2; loop++) {
                await vi.advanceTimersByTimeAsync(10);
                expect(manager.getActiveChannelId('guild-a')).toBe('voice-a');
                player.emit(AudioPlayerStatus.Idle);
                await flushTransitions();
            }
            expect(resources.createElevatorResource).toHaveBeenCalledTimes(3);
            expect(channel.send.mock.calls.filter(([payload]: any[]) => payload.content?.includes('Queue finished')))
                .toHaveLength(1);
            const elevator = player.play.mock.calls.at(-1)![0];
            await vi.advanceTimersByTimeAsync(10);

            expect(manager.getActiveChannelId('guild-a')).toBeUndefined();
            expect(manager.getSnapshot('guild-a')).toEqual({ pending: [] });
            expect(manager.isAutoplayEnabled('guild-a')).toBe(false);
            expect(connection.destroy).toHaveBeenCalledOnce();
            expect(resources.release).toHaveBeenCalledWith(elevator);
            expect(vi.getTimerCount()).toBe(0);
        }
    );

    it('keeps the elevator inactivity deadline when enabling autoplay finds no candidates', async () => {
        vi.useFakeTimers();
        manager = createManager({
            autoplayResolver: { resolveAutoplayCandidates: vi.fn().mockResolvedValue([]) },
            inactivityTimeoutMs: 30
        });
        await manager.connect('guild-a', 'voice-a', {} as any);
        manager.enqueue('guild-a', makeTrack('seed'), null);
        await flushTransitions();
        player.emit(AudioPlayerStatus.Idle);
        await flushTransitions();

        await vi.advanceTimersByTimeAsync(20);
        manager.setAutoplay('guild-a', true);
        await flushTransitions();
        await vi.advanceTimersByTimeAsync(10);

        expect(manager.getActiveChannelId('guild-a')).toBeUndefined();
        expect(connection.destroy).toHaveBeenCalledOnce();
    });

    it('expires during a pending elevator autoplay retry and discards late candidates', async () => {
        vi.useFakeTimers();
        let finishLookup!: (tracks: readonly TrackMetadata[]) => void;
        let lookupSignal!: AbortSignal;
        const autoplayResolver = {
            resolveAutoplayCandidates: vi.fn()
                .mockResolvedValueOnce([])
                .mockImplementation((_seed, _limit, signal) => {
                    lookupSignal = signal;
                    return new Promise(resolve => { finishLookup = resolve; });
                })
        };
        manager = createManager({ autoplayResolver, inactivityTimeoutMs: 30 });
        await manager.connect('guild-a', 'voice-a', {} as any);
        manager.enqueue('guild-a', makeTrack('seed'), null);
        await flushTransitions();
        manager.setAutoplay('guild-a', true);
        player.emit(AudioPlayerStatus.Idle);
        await flushTransitions();
        await vi.advanceTimersByTimeAsync(10);
        player.emit(AudioPlayerStatus.Idle);
        await flushTransitions();
        await vi.advanceTimersByTimeAsync(20);

        expect(manager.getActiveChannelId('guild-a')).toBeUndefined();
        expect(lookupSignal.aborted).toBe(true);
        finishLookup([{ ...makeTrack('late'), autoplay: true }]);
        await flushTransitions();
        expect(resources.createTrackResource).toHaveBeenCalledOnce();
        expect(resources.createElevatorResource).toHaveBeenCalledOnce();
        expect(connection.destroy).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('cancels the elevator inactivity deadline when an autoplay retry starts a track', async () => {
        vi.useFakeTimers();
        const related = { ...makeTrack('related'), autoplay: true };
        manager = createManager({
            autoplayResolver: {
                resolveAutoplayCandidates: vi.fn().mockResolvedValueOnce([]).mockResolvedValue([related])
            },
            inactivityTimeoutMs: 30
        });
        await manager.connect('guild-a', 'voice-a', {} as any);
        manager.enqueue('guild-a', makeTrack('seed'), null);
        await flushTransitions();
        manager.setAutoplay('guild-a', true);
        player.emit(AudioPlayerStatus.Idle);
        await flushTransitions();
        await vi.advanceTimersByTimeAsync(10);
        player.emit(AudioPlayerStatus.Idle);
        await flushTransitions();
        await vi.advanceTimersByTimeAsync(30);

        expect(player.play).toHaveBeenLastCalledWith(expect.objectContaining({ metadata: related }));
        expect(manager.getActiveChannelId('guild-a')).toBe('voice-a');
        expect(connection.destroy).not.toHaveBeenCalled();
    });

    it('prioritizes a manual queue addition over an autoplay lookup already in progress', async () => {
        const related = { ...makeTrack('related'), autoplay: true };
        const manual = makeTrack('manual');
        let finishLookup!: (tracks: readonly TrackMetadata[]) => void;
        const autoplayResolver = {
            resolveAutoplayCandidates: vi.fn()
                .mockImplementationOnce(() => new Promise(resolve => { finishLookup = resolve; }))
                .mockResolvedValue([])
        };
        manager = createManager({ autoplayResolver });
        await manager.connect('guild-a', 'voice-a', {} as any);
        manager.enqueue('guild-a', makeTrack('seed'), null);
        await flushTransitions();
        manager.setAutoplay('guild-a', true);
        player.emit(AudioPlayerStatus.Idle);
        await flushTransitions();

        manager.enqueue('guild-a', manual, null);
        await flushTransitions();
        expect(player.play).toHaveBeenLastCalledWith(expect.objectContaining({ metadata: manual }));
        finishLookup([related]);
        await flushTransitions();
        expect(player.play).toHaveBeenLastCalledWith(expect.objectContaining({ metadata: manual }));
        expect(player.play.mock.calls.map(([resource]) => resource.metadata.id)).not.toContain('related');
    });

    it('finishes the current track before returning to elevator music when autoplay is disabled', async () => {
        const related = { ...makeTrack('related'), autoplay: true };
        const autoplayResolver = {
            resolveAutoplayCandidates: vi.fn().mockResolvedValue([related])
        };
        manager = createManager({
            autoplayResolver: autoplayResolver as AutoplayTrackResolver
        });
        await manager.connect('guild-a', 'voice-a', {} as any);
        manager.enqueue('guild-a', makeTrack('seed'), null);
        await flushTransitions();
        manager.setAutoplay('guild-a', true);
        player.emit(AudioPlayerStatus.Idle);
        await flushTransitions();

        expect(manager.setAutoplay('guild-a', false)).toBe(true);
        expect(player.stop).toHaveBeenCalledTimes(0);
        expect(player.play).toHaveBeenLastCalledWith(expect.objectContaining({ metadata: related }));

        player.emit(AudioPlayerStatus.Idle);
        await flushTransitions();
        expect(player.play).toHaveBeenLastCalledWith(expect.objectContaining({
            metadata: expect.objectContaining({ kind: 'elevator' })
        }));
        expect(autoplayResolver.resolveAutoplayCandidates).toHaveBeenCalledTimes(2);
    });

    it('discards a released preload and constructs a fresh resource for the track', async () => {
        await manager.connect('guild-a', 'voice-a', {} as any);
        manager.enqueue('guild-a', makeTrack('one'), null);
        await flushTransitions();
        manager.enqueue('guild-a', makeTrack('two'), null);
        await flushTransitions();
        const stalePreload = resources.createTrackResource.mock.results[1]!.value;
        resources.release(stalePreload);

        player.emit(AudioPlayerStatus.Idle);
        await flushTransitions();

        expect(resources.release).toHaveBeenCalledWith(stalePreload);
        expect(resources.createTrackResource).toHaveBeenCalledTimes(3);
        expect(resources.createTrackResource).toHaveBeenLastCalledWith(makeTrack('two'), expect.objectContaining({ guildId: 'guild-a' }));
        expect(player.play).not.toHaveBeenLastCalledWith(stalePreload);
    });

    it('falls back to on-demand construction after preloading fails', async () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        await manager.connect('guild-a', 'voice-a', {} as any);
        manager.enqueue('guild-a', makeTrack('one'), null);
        await flushTransitions();
        resources.createTrackResource
            .mockImplementationOnce(() => { throw new Error('preload failed'); })
            .mockImplementationOnce((track: TrackMetadata) => makeResource(track));

        manager.enqueue('guild-a', makeTrack('two'), null);
        await flushTransitions();
        player.emit(AudioPlayerStatus.Idle);
        await flushTransitions();

        expect(errorSpy).toHaveBeenCalledWith(
            expect.stringContaining('audio.preload_failed')
        );
        expect(player.play).toHaveBeenLastCalledWith(expect.objectContaining({
            metadata: expect.objectContaining({ id: 'two' })
        }));
    });

    it('replaces elevator music even when player.stop reports no transition', async () => {
        await manager.connect('guild-a', 'voice-a', {} as any);
        manager.enqueue('guild-a', makeTrack('one'), null);
        await flushTransitions();
        player.emit(AudioPlayerStatus.Idle);
        await flushTransitions();
        player.stop.mockReturnValueOnce(false);

        expect(manager.enqueue('guild-a', makeTrack('two'), null).startsImmediately).toBe(true);
        await flushTransitions();
        expect(resources.release).toHaveBeenCalledWith(expect.objectContaining({
            metadata: expect.objectContaining({ kind: 'elevator' })
        }));
        expect(player.play).toHaveBeenLastCalledWith(expect.objectContaining({
            metadata: expect.objectContaining({ id: 'two' })
        }));
    });

    it('skips resource construction failures and continues to the next queued track', async () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const channel = { send: vi.fn().mockResolvedValue(undefined) } as any;
        resources.createTrackResource
            .mockImplementationOnce(() => { throw new Error('bad source'); })
            .mockImplementationOnce((track: TrackMetadata) => makeResource(track));
        await manager.connect('guild-a', 'voice-a', {} as any);

        manager.enqueue('guild-a', makeTrack('bad'), channel);
        manager.enqueue('guild-a', makeTrack('good'), channel);
        await flushTransitions();

        expect(player.play).toHaveBeenCalledWith(expect.objectContaining({
            metadata: expect.objectContaining({ id: 'good' })
        }));
        expect(channel.send).toHaveBeenCalledWith(expect.objectContaining({
            content: expect.stringContaining('Couldn’t play')
        }));
        expect(errorSpy).toHaveBeenCalled();
    });

    it('releases a queued resource when player submission throws and announces only the next track', async () => {
        vi.useFakeTimers();
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const channel = { send: vi.fn().mockResolvedValue(undefined) } as any;
        let currentBeforeFallback: AudioMetadata | undefined;
        let timersBeforeFallback: number | undefined;
        player.play.mockImplementationOnce(() => { throw new Error('player rejected resource'); });
        resources.createTrackResource
            .mockImplementationOnce(makeResource)
            .mockImplementationOnce(track => {
                currentBeforeFallback = manager.getSnapshot('guild-a')?.current;
                timersBeforeFallback = vi.getTimerCount();
                return makeResource(track);
            });

        await manager.connect('guild-a', 'voice-a', {} as any);
        const next = makeTrack('good');
        manager.enqueue('guild-a', makeTrack('bad'), channel);
        manager.enqueue('guild-a', next, channel);
        await flushTransitions();

        const failed = player.play.mock.calls[0]![0];
        expect(resources.release.mock.calls.filter(([resource]) => resource)).toEqual([[failed]]);
        expect(currentBeforeFallback).toBeUndefined();
        expect(timersBeforeFallback).toBe(0);
        expect(manager.getSnapshot('guild-a')?.current).toEqual(next);
        expect(channel.send).toHaveBeenCalledTimes(2);
        expect(channel.send).toHaveBeenNthCalledWith(1, expect.objectContaining({
            content: expect.stringContaining('Couldn’t play Track bad')
        }));
        expect(channel.send.mock.calls[1]![0].embeds[0].toJSON().title).toBe(next.title);
        expect(vi.getTimerCount()).toBe(1);

        manager.disconnect('guild-a');
        expect(vi.getTimerCount()).toBe(0);
    });

    it('releases a rejected autoplay resource and falls back to elevator music', async () => {
        vi.useFakeTimers();
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const channel = { send: vi.fn().mockResolvedValue(undefined) } as any;
        const related = { ...makeTrack('related'), autoplay: true };
        manager = createManager({
            autoplayResolver: { resolveAutoplayCandidates: vi.fn().mockResolvedValue([related]) }
        });
        await manager.connect('guild-a', 'voice-a', {} as any);
        manager.enqueue('guild-a', makeTrack('seed'), channel);
        await flushTransitions();
        manager.setAutoplay('guild-a', true);
        channel.send.mockClear();
        resources.release.mockClear();

        let timersBeforeFallback: number | undefined;
        resources.createElevatorResource.mockImplementationOnce(() => {
            timersBeforeFallback = vi.getTimerCount();
            return makeResource({ kind: 'elevator', id: 'elevator', title: 'Elevator Music' });
        });
        player.play.mockImplementationOnce(() => { throw new Error('player rejected resource'); });
        player.emit(AudioPlayerStatus.Idle);
        await flushTransitions();

        const [seed, failed, fallback] = player.play.mock.calls.map(([resource]) => resource);
        expect(failed.metadata).toEqual(related);
        expect(resources.release.mock.calls.filter(([resource]) => resource)).toEqual([[seed], [failed]]);
        expect(timersBeforeFallback).toBe(0);
        expect(fallback.metadata.kind).toBe('elevator');
        expect(manager.getSnapshot('guild-a')?.current?.kind).toBe('elevator');
        expect(channel.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            content: expect.stringContaining('Queue finished')
        }));
        expect(vi.getTimerCount()).toBe(1);
    });

    it('enforces the pending queue capacity', async () => {
        await manager.connect('guild-a', 'voice-a', {} as any);
        manager.enqueue('guild-a', makeTrack('playing'), null);
        await flushTransitions();

        for (let index = 0; index < 50; index++) {
            expect(manager.enqueue('guild-a', makeTrack(`queued-${index}`), null).accepted).toBe(true);
        }
        expect(manager.isQueueFull('guild-a')).toBe(true);
        expect(manager.enqueue('guild-a', makeTrack('overflow'), null)).toEqual({
            accepted: false, startsImmediately: false, position: 50
        });
    });

    it('rejects queue operations without an active session', () => {
        expect(() => manager.enqueue('missing', makeTrack('one'), null)).toThrow(
            'No active audio session for guild missing.'
        );
        expect(manager.isQueueFull('missing')).toBe(false);
        expect(manager.skip('missing')).toBe(false);
        expect(manager.getSnapshot('missing')).toEqual({ pending: [] });
    });

    it('logs player and connection errors and notifies for failed tracks', async () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const channel = { send: vi.fn().mockRejectedValue(new Error('send failed')) } as any;
        await manager.connect('guild-a', 'voice-a', {} as any);
        manager.enqueue('guild-a', makeTrack('one'), channel);
        await flushTransitions();

        player.emit('error', { resource: { metadata: makeTrack('one') } });
        connection.emit('error', new Error('voice failed'));
        await flushTransitions();
        expect(errorSpy).toHaveBeenCalledWith(
            expect.stringContaining('audio.player_failed')
        );
        expect(errorSpy).toHaveBeenCalledWith(
            expect.stringContaining('voice.connection_error')
        );
        await vi.waitFor(() => expect(errorSpy).toHaveBeenCalledWith(
            expect.stringContaining('audio.notification_failed')
        ));
    });

    it('clears the session when the connection is destroyed', async () => {
        await manager.connect('guild-a', 'voice-a', {} as any);
        connection.state = { status: VoiceConnectionStatus.Destroyed };
        connection.emit('stateChange', {}, connection.state);
        expect(manager.getActiveChannelId('guild-a')).toBeUndefined();
        expect(connection.destroy).not.toHaveBeenCalled();
    });

    it('recovers transient disconnects and updates the channel', async () => {
        const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
        await manager.connect('guild-a', 'voice-a', {} as any);
        connection.joinConfig.channelId = 'voice-recovered';
        const disconnected = {
            status: VoiceConnectionStatus.Disconnected,
            reason: VoiceConnectionDisconnectReason.WebSocketClose,
            closeCode: 4015
        };
        connection.state = disconnected;
        connection.emit('stateChange', {}, disconnected);
        await flushTransitions();

        expect(entersStateMock).toHaveBeenCalledWith(
            connection,
            VoiceConnectionStatus.Ready,
            expect.any(AbortSignal)
        );
        expect(manager.getActiveChannelId('guild-a')).toBe('voice-recovered');
        expect(infoSpy).toHaveBeenCalled();
        expect(infoSpy.mock.calls.map(([line]) => JSON.parse(line))).toEqual(expect.arrayContaining([
            expect.objectContaining({ event: 'voice.recovery_succeeded', guildId: 'guild-a' })
        ]));
    });

    it('keeps the session when a ready state cancels an in-flight recovery', async () => {
        vi.spyOn(console, 'info').mockImplementation(() => undefined);
        let recoverySignal: AbortSignal | undefined;
        await manager.connect('guild-a', 'voice-a', {} as any);
        entersStateMock.mockImplementationOnce((_target, _status, signal: AbortSignal) => {
            recoverySignal = signal;
            return new Promise((_resolve, reject) => {
                signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
            });
        });
        const disconnected = {
            status: VoiceConnectionStatus.Disconnected,
            reason: VoiceConnectionDisconnectReason.WebSocketClose,
            closeCode: 4015
        };
        connection.state = disconnected;
        connection.emit('stateChange', {}, disconnected);
        await flushTransitions();
        const recoveringNetworking = connection.state.networking;

        const ready = {
            status: VoiceConnectionStatus.Ready,
            networking: connection.state.networking
        };
        connection.state = ready;
        connection.emit('stateChange', disconnected, ready);
        await flushTransitions();

        expect(recoverySignal?.aborted).toBe(true);
        expect(recoveringNetworking.destroy).not.toHaveBeenCalled();
        expect(manager.getActiveChannelId('guild-a')).toBe('voice-a');
        expect(connection.destroy).not.toHaveBeenCalled();
    });

    it('closes and notifies after transient recovery fails', async () => {
        vi.useFakeTimers();
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        vi.spyOn(console, 'info').mockImplementation(() => undefined);
        const channel = { send: vi.fn().mockResolvedValue(undefined) } as any;
        await manager.connect('guild-a', 'voice-a', {} as any);
        manager.enqueue('guild-a', makeTrack('one'), channel);
        await flushTransitions();
        entersStateMock.mockRejectedValue(new Error('voice unavailable'));
        const disconnected = {
            status: VoiceConnectionStatus.Disconnected,
            reason: VoiceConnectionDisconnectReason.WebSocketClose,
            closeCode: 4015
        };
        connection.state = disconnected;
        connection.emit('stateChange', {}, disconnected);

        await vi.advanceTimersByTimeAsync(30_000);
        await vi.waitFor(() => expect(manager.getActiveChannelId('guild-a')).toBeUndefined());
        expect(entersStateMock).toHaveBeenCalledTimes(5);
        expect(connection.configureNetworking).toHaveBeenCalledTimes(5);
        expect(connection.rejoin).not.toHaveBeenCalled();
        expect(errorSpy).toHaveBeenCalledWith(
            expect.stringContaining('voice.recovery_failed')
        );
        expect(channel.send).toHaveBeenCalledWith(expect.objectContaining({
            content: expect.stringContaining('Voice connection lost')
        }));
        expect(channel.send).toHaveBeenCalledWith(expect.objectContaining({
            content: expect.stringContaining('about 2 minutes')
        }));
    });

    it.each(['failed', 'skipped'])('does not add a %s buffering track to playback history', async reason => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const resolver = { resolveAutoplayCandidates: vi.fn().mockResolvedValue([]) };
        const coordinator = new AutoplayCoordinator({ resolver });
        const recorded = vi.spyOn(coordinator, 'recordStartedTrack');
        const channel = { send: vi.fn().mockResolvedValue(undefined) } as any;
        manager = createManager({ autoplayCoordinator: coordinator });
        await manager.connect('guild-a', 'voice-a', {} as any);
        manager.enqueue('guild-a', makeTrack('seed'), channel);
        await flushTransitions();
        player.play.mockImplementationOnce(() => { player.state = { status: AudioPlayerStatus.Buffering }; });
        manager.enqueue('guild-a', makeTrack('buffered'), channel);
        player.emit(AudioPlayerStatus.Idle);
        await flushTransitions();
        const buffered = resources.createTrackResource.mock.results.find(result => result.value.metadata.id === 'buffered')!.value;
        manager.setAutoplay('guild-a', true);
        await flushTransitions();
        if (reason === 'failed') player.emit('error', Object.assign(new Error('buffering failed'), { resource: buffered }));
        else expect(manager.skip('guild-a')).toBe(true);
        player.emit(AudioPlayerStatus.Idle);
        await flushTransitions();

        expect(recorded.mock.calls.map(call => call[2].id)).toEqual(['seed']);
        expect(resolver.resolveAutoplayCandidates).toHaveBeenCalled();
        expect(resolver.resolveAutoplayCandidates.mock.calls.every(call => call[0].id === 'seed')).toBe(true);
        expect(channel.send.mock.calls.filter(([message]: any[]) => message.embeds)).toHaveLength(1);
    });

    it('records and announces a resource only on its first Playing event', async () => {
        const coordinator = new AutoplayCoordinator();
        const recorded = vi.spyOn(coordinator, 'recordStartedTrack');
        const channel = { send: vi.fn().mockResolvedValue(undefined) } as any;
        manager = createManager({ autoplayCoordinator: coordinator });
        player.play.mockImplementationOnce(() => { player.state = { status: AudioPlayerStatus.Buffering }; });
        await manager.connect('guild-a', 'voice-a', {} as any);
        manager.enqueue('guild-a', makeTrack('one'), channel);
        await flushTransitions();
        const resource = resources.createTrackResource.mock.results[0]!.value;
        expect(recorded).not.toHaveBeenCalled();
        expect(channel.send).not.toHaveBeenCalled();
        player.emit('stateChange', { status: AudioPlayerStatus.Buffering }, { status: AudioPlayerStatus.Playing, resource });
        player.emit('stateChange', { status: AudioPlayerStatus.Paused }, { status: AudioPlayerStatus.Playing, resource });
        expect(recorded).toHaveBeenCalledOnce();
        expect(channel.send.mock.calls.filter(([message]: any[]) => message.embeds)).toHaveLength(1);
    });

    it('keeps playback active if creating or sending the start notification fails', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const channel = { send: vi.fn(() => { throw new Error('notification failed'); }) } as any;
        await manager.connect('guild-a', 'voice-a', {} as any);
        manager.enqueue('guild-a', makeTrack('one'), channel);
        await flushTransitions();
        const resource = resources.createTrackResource.mock.results[0]!.value;
        expect(manager.getSnapshot('guild-a').current?.id).toBe('one');
        expect(resources.release).not.toHaveBeenCalledWith(resource);
    });

    it('keeps a long emoji title playing and renders its start notification', async () => {
        const channel = { send: vi.fn().mockResolvedValue(undefined) } as any;
        const item = { ...makeTrack('long-title'), title: '🎵'.repeat(200) };
        await manager.connect('guild-a', 'voice-a', {} as any);
        manager.enqueue('guild-a', item, channel);
        await flushTransitions();
        const resource = resources.createTrackResource.mock.results[0]!.value;
        expect(manager.getSnapshot('guild-a').current?.id).toBe('long-title');
        expect(resources.release).not.toHaveBeenCalledWith(resource);
        const embed = channel.send.mock.calls[0][0].embeds[0].toJSON();
        expect(embed.title.length).toBeLessThanOrEqual(256);
        expect(embed.title).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
    });

    it('logs actual playback once and a failed end without repeating a source error', async () => {
        const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
        player.play.mockImplementationOnce(() => { player.state = { status: AudioPlayerStatus.Buffering }; });
        await runWithLogContext({ interactionId: 'old-command' }, () => manager.connect('guild-a', 'voice-a', {} as any));
        manager.enqueue('guild-a', makeTrack('one'), null);
        await flushTransitions();
        const resource = resources.createTrackResource.mock.results[0].value;
        expect(info.mock.calls.filter(([line]) => JSON.parse(line).event === 'audio.track_started')).toHaveLength(0);
        player.emit('stateChange', { status: 'buffering' }, { status: AudioPlayerStatus.Playing, resource });
        player.emit('stateChange', { status: 'buffering' }, { status: AudioPlayerStatus.Playing, resource });
        reportResourceFailure(resource, new Error('source error'), { guildId: 'guild-a' });
        player.emit('error', Object.assign(new Error('wrapped error'), { resource }));
        player.emit(AudioPlayerStatus.Idle);
        await flushTransitions();
        expect(errors).toHaveBeenCalledOnce();
        const records = info.mock.calls.map(([line]) => JSON.parse(line));
        expect(records.filter(record => record.event === 'audio.track_started')).toHaveLength(1);
        expect(records.find(record => record.event === 'audio.track_ended')).toMatchObject({ reason: 'failed', started: true, trackId: 'one' });
        expect(records.every(record => !('interactionId' in record))).toBe(true);
    });

    it('observes failed scheduled work without an unhandled rejection', async () => {
        const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        await manager.connect('guild-a', 'voice-a', {} as any);
        const session = (manager as any).sessions.get('guild-a');
        await expect((manager as any).schedule(session, async () => { throw new Error('transition failure'); })).resolves.toBeUndefined();
        expect(errors.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
            expect.objectContaining({ event: 'audio.transition_failed', guildId: 'guild-a', error: expect.objectContaining({ message: 'transition failure' }) })
        ]);
    });

    it('recovers a transient outage on a later backoff attempt', async () => {
        vi.useFakeTimers();
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        vi.spyOn(console, 'info').mockImplementation(() => undefined);
        await manager.connect('guild-a', 'voice-a', {} as any);
        entersStateMock
            .mockRejectedValueOnce(new Error('voice unavailable'))
            .mockRejectedValueOnce(new Error('voice unavailable'))
            .mockResolvedValueOnce(connection);
        const disconnected = {
            status: VoiceConnectionStatus.Disconnected,
            reason: VoiceConnectionDisconnectReason.WebSocketClose,
            closeCode: 4015
        };
        connection.state = disconnected;
        connection.emit('stateChange', {}, disconnected);

        await vi.advanceTimersByTimeAsync(6_000);
        await flushTransitions();

        expect(connection.configureNetworking).toHaveBeenCalledTimes(3);
        expect(connection.rejoin).not.toHaveBeenCalled();
        expect(manager.getActiveChannelId('guild-a')).toBe('voice-a');
        expect(connection.destroy).not.toHaveBeenCalled();
    });

    it('replaces an already opening socket on the first recovery attempt', async () => {
        vi.spyOn(console, 'info').mockImplementation(() => undefined);
        await manager.connect('guild-a', 'voice-a', {} as any);
        const oldNetworking = Object.assign(new EventEmitter(), { destroy: vi.fn() });
        const connecting = { status: VoiceConnectionStatus.Connecting, networking: oldNetworking };
        connection.state = connecting;
        connection.emit('stateChange', {}, connecting);
        await flushTransitions();

        expect(connection.configureNetworking).toHaveBeenCalledOnce();
        expect(oldNetworking.destroy).toHaveBeenCalledOnce();
        expect(connection.state.networking).not.toBe(oldNetworking);
    });

    it('opens a new voice WebSocket for each failed recovery attempt', async () => {
        vi.useFakeTimers();
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        vi.spyOn(console, 'info').mockImplementation(() => undefined);
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        manager = createManager({
            voiceRecoveryPolicy: new VoiceRecoveryPolicy({
                maxAttempts: 2,
                initialBackoffMs: 10,
                attemptTimeoutMs: 20
            })
        });
        await manager.connect('guild-a', 'voice-a', {} as any);
        entersStateMock
            .mockRejectedValueOnce(new Error('Unexpected server response: 521'))
            .mockImplementation((_target, _status, signal: AbortSignal) => (
                new Promise((_resolve, reject) => {
                    signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
                })
            ));

        const oldState = connection.state;
        connection.state = { status: VoiceConnectionStatus.Signalling };
        connection.emit('stateChange', oldState, connection.state);
        await flushTransitions();
        const firstNetworking = connection.configureNetworking.mock.results[0]!.value;

        expect(firstNetworking.destroy).toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(10);
        const secondNetworking = connection.state.networking;
        expect(secondNetworking).not.toBe(firstNetworking);
        expect(connection.configureNetworking).toHaveBeenCalledTimes(2);

        await vi.advanceTimersByTimeAsync(20);
        expect(secondNetworking.destroy).toHaveBeenCalled();
        expect(connection.rejoin).not.toHaveBeenCalled();
        expect(manager.getActiveChannelId('guild-a')).toBeUndefined();
    });

    it('keeps recovering when a concurrent connect times out', async () => {
        vi.spyOn(console, 'info').mockImplementation(() => undefined);
        await manager.connect('guild-a', 'voice-a', {} as any);
        entersStateMock.mockImplementationOnce((_target, _status, signal: AbortSignal) => (
            new Promise((_resolve, reject) => {
                signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
            })
        ));
        const disconnected = {
            status: VoiceConnectionStatus.Disconnected,
            reason: VoiceConnectionDisconnectReason.WebSocketClose,
            closeCode: 4015
        };
        connection.state = disconnected;
        connection.emit('stateChange', {}, disconnected);
        await flushTransitions();

        entersStateMock.mockRejectedValueOnce(new Error('command readiness timed out'));
        await expect(manager.connect('guild-a', 'voice-a', {} as any)).rejects.toThrow(
            'command readiness timed out'
        );
        expect(connection.destroy).not.toHaveBeenCalled();
        expect(manager.getActiveChannelId('guild-a')).toBe('voice-a');

        const ready = { status: VoiceConnectionStatus.Ready };
        connection.state = ready;
        connection.emit('stateChange', disconnected, ready);
        await flushTransitions();
        expect(connection.destroy).not.toHaveBeenCalled();
    });

    it('waits for voice readiness before starting the next queued track', async () => {
        vi.spyOn(console, 'info').mockImplementation(() => undefined);
        await manager.connect('guild-a', 'voice-a', {} as any);
        manager.enqueue('guild-a', makeTrack('one'), null);
        manager.enqueue('guild-a', makeTrack('two'), null);
        await flushTransitions();

        const disconnected = {
            status: VoiceConnectionStatus.Disconnected,
            reason: VoiceConnectionDisconnectReason.WebSocketClose,
            closeCode: 4015
        };
        connection.state = disconnected;
        connection.emit('stateChange', {}, disconnected);
        player.emit(AudioPlayerStatus.Idle);
        await flushTransitions();

        expect(manager.getSnapshot('guild-a').current).toBeUndefined();
        expect(manager.getSnapshot('guild-a').pending.map(track => track.id)).toEqual(['two']);

        const ready = { status: VoiceConnectionStatus.Ready };
        connection.state = ready;
        connection.emit('stateChange', disconnected, ready);
        await flushTransitions();
        expect(manager.getSnapshot('guild-a').current?.id).toBe('two');
    });

    it('starts the fallback and inactivity timer when the last track ends during recovery', async () => {
        vi.useFakeTimers();
        manager = createManager({ inactivityTimeoutMs: 30 });
        await manager.connect('guild-a', 'voice-a', {} as any);
        manager.enqueue('guild-a', makeTrack('one'), null);
        await flushTransitions();
        const disconnected = { status: VoiceConnectionStatus.Disconnected, reason: VoiceConnectionDisconnectReason.WebSocketClose, closeCode: 4015 };
        connection.state = disconnected;
        connection.emit('stateChange', {}, disconnected);
        player.emit(AudioPlayerStatus.Idle);
        await flushTransitions();
        expect(manager.getSnapshot('guild-a').current).toBeUndefined();
        expect(resources.createElevatorResource).not.toHaveBeenCalled();

        const ready = { status: VoiceConnectionStatus.Ready };
        connection.state = ready;
        connection.emit('stateChange', disconnected, ready);
        await flushTransitions();
        expect(manager.getSnapshot('guild-a').current?.kind).toBe('elevator');
        await vi.advanceTimersByTimeAsync(30);
        expect(manager.getActiveChannelId('guild-a')).toBeUndefined();
        expect(connection.destroy).toHaveBeenCalledOnce();
    });

    it('resumes autoplay when the final track ends during recovery', async () => {
        const related = { ...makeTrack('related'), autoplay: true };
        manager = createManager({ autoplayResolver: { resolveAutoplayCandidates: vi.fn().mockResolvedValue([related]) } });
        await manager.connect('guild-a', 'voice-a', {} as any);
        manager.enqueue('guild-a', makeTrack('one'), null);
        await flushTransitions();
        manager.setAutoplay('guild-a', true);
        await flushTransitions();
        const disconnected = { status: VoiceConnectionStatus.Disconnected, reason: VoiceConnectionDisconnectReason.WebSocketClose, closeCode: 4015 };
        connection.state = disconnected;
        connection.emit('stateChange', {}, disconnected);
        player.emit(AudioPlayerStatus.Idle);
        await flushTransitions();
        expect(manager.getSnapshot('guild-a').current).toBeUndefined();
        const ready = { status: VoiceConnectionStatus.Ready };
        connection.state = ready;
        connection.emit('stateChange', disconnected, ready);
        await flushTransitions();
        expect(manager.getSnapshot('guild-a').current).toMatchObject({ id: 'related', autoplay: true });
    });

    it('does not submit autoplay or fallback if voice disconnects while selecting', async () => {
        let finishLookup!: (tracks: TrackMetadata[]) => void;
        manager = createManager({ autoplayResolver: { resolveAutoplayCandidates: vi.fn(() => new Promise(resolve => { finishLookup = resolve; })) } });
        await manager.connect('guild-a', 'voice-a', {} as any);
        manager.enqueue('guild-a', makeTrack('one'), null);
        await flushTransitions();
        manager.setAutoplay('guild-a', true);
        player.emit(AudioPlayerStatus.Idle);
        await flushTransitions();
        const disconnected = { status: VoiceConnectionStatus.Disconnected, reason: VoiceConnectionDisconnectReason.WebSocketClose, closeCode: 4015 };
        connection.state = disconnected;
        connection.emit('stateChange', {}, disconnected);
        finishLookup([{ ...makeTrack('related'), autoplay: true }]);
        await flushTransitions();
        expect(manager.getSnapshot('guild-a').current).toBeUndefined();
        expect(resources.createElevatorResource).not.toHaveBeenCalled();
        const ready = { status: VoiceConnectionStatus.Ready };
        connection.state = ready;
        connection.emit('stateChange', disconnected, ready);
        await flushTransitions();
        expect(manager.getSnapshot('guild-a').current?.id).toBe('related');
    });

    it('does not create fallback audio for a fresh idle session on Ready', async () => {
        await manager.connect('guild-a', 'voice-a', {} as any);
        player.emit(AudioPlayerStatus.Idle);
        const ready = { status: VoiceConnectionStatus.Ready };
        connection.state = ready;
        connection.emit('stateChange', {}, ready);
        await flushTransitions();
        expect(resources.createElevatorResource).not.toHaveBeenCalled();
    });

    it('does not resume a session intentionally closed during recovery', async () => {
        await manager.connect('guild-a', 'voice-a', {} as any);
        manager.enqueue('guild-a', makeTrack('one'), null);
        await flushTransitions();
        const disconnected = { status: VoiceConnectionStatus.Disconnected, reason: VoiceConnectionDisconnectReason.WebSocketClose, closeCode: 4015 };
        connection.state = disconnected;
        connection.emit('stateChange', {}, disconnected);
        player.emit(AudioPlayerStatus.Idle);
        await flushTransitions();
        manager.disconnect('guild-a');
        const ready = { status: VoiceConnectionStatus.Ready };
        connection.state = ready;
        connection.emit('stateChange', disconnected, ready);
        await flushTransitions();
        expect(resources.createElevatorResource).not.toHaveBeenCalled();
        expect(manager.getActiveChannelId('guild-a')).toBeUndefined();
    });

    it('closes after failed external-disconnect recovery', async () => {
        vi.spyOn(console, 'info').mockImplementation(() => undefined);
        const channel = { send: vi.fn().mockResolvedValue(undefined) } as any;
        await manager.connect('guild-a', 'voice-a', {} as any);
        manager.enqueue('guild-a', makeTrack('one'), channel);
        await flushTransitions();
        entersStateMock.mockRejectedValueOnce(new Error('gone'));
        const disconnected = {
            status: VoiceConnectionStatus.Disconnected,
            reason: VoiceConnectionDisconnectReason.Manual
        };
        connection.state = disconnected;
        connection.emit('stateChange', {}, disconnected);

        await vi.waitFor(() => expect(manager.getActiveChannelId('guild-a')).toBeUndefined());
        expect(connection.destroy).toHaveBeenCalled();
        expect(channel.send).toHaveBeenCalledWith(expect.objectContaining({
            content: expect.stringContaining('Disconnected from voice')
        }));
    });

    it.each([4006, 4009])('rejoins with fresh credentials after voice close %i and preserves playback', async (code) => {
        vi.spyOn(console, 'info').mockImplementation(() => undefined);
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const adapterCreator = vi.fn() as any;
        await manager.connect('guild-a', 'voice-a', adapterCreator);
        manager.enqueue('guild-a', makeTrack('one'), null);
        manager.enqueue('guild-a', makeTrack('two'), null);
        manager.setAutoplay('guild-a', true);
        await flushTransitions();
        const snapshot = manager.getSnapshot('guild-a');
        resources.release.mockClear();
        const staleNetworking = connection.state.networking;
        const replacement = createConnection(VoiceConnectionStatus.Connecting);
        joinMock.mockReturnValue(replacement);

        staleNetworking.emit('close', code);
        await flushTransitions();

        expect(connection.destroy).toHaveBeenCalledOnce();
        expect(connection.configureNetworking).not.toHaveBeenCalled();
        expect(replacement.configureNetworking).not.toHaveBeenCalled();
        expect(joinMock).toHaveBeenLastCalledWith(expect.objectContaining({
            guildId: 'guild-a', channelId: 'voice-a', adapterCreator
        }));
        expect(replacement.subscribe).toHaveBeenCalledWith(player);
        expect(playerFactoryMock).toHaveBeenCalledOnce();
        expect(manager.getSnapshot('guild-a')).toEqual(snapshot);
        expect(manager.isAutoplayEnabled('guild-a')).toBe(true);
        expect(resources.release).not.toHaveBeenCalled();
        expect(player.stop).not.toHaveBeenCalled();

        // Late events from the destroyed connection must not clear the new session.
        connection.emit('stateChange', {}, { status: VoiceConnectionStatus.Destroyed });
        staleNetworking.emit('close', 4021);
        expect(manager.getActiveChannelId('guild-a')).toBe('voice-a');
        const oldState = replacement.state;
        replacement.state = { ...oldState, status: VoiceConnectionStatus.Ready };
        replacement.emit('stateChange', oldState, replacement.state);
        expect(await manager.connect('guild-a', 'voice-a', adapterCreator)).toBe(replacement);

        // The replacement retains terminal-close handling too.
        replacement.state.networking.emit('close', 4022);
        expect(manager.getActiveChannelId('guild-a')).toBeUndefined();
        expect(replacement.destroy).toHaveBeenCalledOnce();
    });

    it('interrupts an in-flight socket retry when Discord invalidates the session', async () => {
        vi.useFakeTimers();
        vi.spyOn(console, 'info').mockImplementation(() => undefined);
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        await manager.connect('guild-a', 'voice-a', {} as any);
        let waitingSignal: AbortSignal | undefined;
        entersStateMock.mockImplementationOnce((_target, _status, signal: AbortSignal) => {
            waitingSignal = signal;
            return new Promise((_resolve, reject) => {
                signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            });
        });
        const oldState = connection.state;
        connection.state = { status: VoiceConnectionStatus.Signalling };
        connection.emit('stateChange', oldState, connection.state);
        await flushTransitions();
        const retryNetworking = connection.state.networking;
        const replacement = createConnection(VoiceConnectionStatus.Signalling);
        joinMock.mockReturnValue(replacement);

        retryNetworking.emit('close', 4006);
        await flushTransitions();
        expect(waitingSignal?.aborted).toBe(true);
        await vi.advanceTimersByTimeAsync(2_000);

        expect(joinMock).toHaveBeenCalledTimes(2);
        expect(connection.destroy).toHaveBeenCalledOnce();
        expect(entersStateMock).toHaveBeenLastCalledWith(replacement, VoiceConnectionStatus.Ready, expect.any(AbortSignal));
        expect(manager.getActiveChannelId('guild-a')).toBe('voice-a');
        expect(replacement.configureNetworking).not.toHaveBeenCalled();
    });

    it('bounds fresh-session retries and clears resources when they all fail', async () => {
        vi.useFakeTimers();
        vi.spyOn(console, 'info').mockImplementation(() => undefined);
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        manager = createManager({
            voiceRecoveryPolicy: new VoiceRecoveryPolicy({ maxAttempts: 2, initialBackoffMs: 10, attemptTimeoutMs: 20 })
        });
        await manager.connect('guild-a', 'voice-a', {} as any);
        manager.enqueue('guild-a', makeTrack('one'), null);
        manager.enqueue('guild-a', makeTrack('two'), null);
        await flushTransitions();
        const replacements = [createConnection(VoiceConnectionStatus.Signalling), createConnection(VoiceConnectionStatus.Signalling)];
        joinMock.mockReturnValueOnce(replacements[0]).mockReturnValueOnce(replacements[1]);
        entersStateMock.mockImplementation((_target, _status, signal: AbortSignal) => new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }));

        connection.state.networking.emit('close', 4006);
        await vi.advanceTimersByTimeAsync(50);

        expect(joinMock).toHaveBeenCalledTimes(3);
        expect(manager.getActiveChannelId('guild-a')).toBeUndefined();
        expect(replacements.every(item => item.destroy.mock.calls.length === 1)).toBe(true);
        expect(resources.release).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ id: 'one' }) }));
        expect(resources.release).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ id: 'two' }) }));
        expect(vi.getTimerCount()).toBe(0);
    });

    it('discards cached gateway credentials and sends a leave/join through the real voice adapter', async () => {
        vi.spyOn(console, 'info').mockImplementation(() => undefined);
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const voice = await vi.importActual<typeof import('@discordjs/voice')>('@discordjs/voice');
        const sendPayload = vi.fn().mockReturnValue(true);
        const adapterCreator = vi.fn(() => ({ sendPayload, destroy: vi.fn() }));
        joinMock.mockImplementation(voice.joinVoiceChannel);
        playerFactoryMock.mockReturnValue(voice.createAudioPlayer());
        // Stub readiness so no socket is opened; exercise the real connection and adapter lifecycle.
        const original = await manager.connect('guild-a', 'voice-a', adapterCreator);
        original.packets.state = { session_id: 'expired-session', user_id: 'bot', channel_id: 'voice-a' } as any;
        original.packets.server = { endpoint: 'expired-endpoint', token: 'expired-token', guild_id: 'guild-a' };
        const session = (manager as any).sessions.get('guild-a');
        session.needsFreshVoiceSession = true;

        await (manager as any).recoverConnection(session);

        expect(original.state.status).toBe(VoiceConnectionStatus.Destroyed);
        expect(session.connection).not.toBe(original);
        expect(session.connection.packets).toEqual({});
        expect(adapterCreator).toHaveBeenCalledTimes(2);
        expect(sendPayload.mock.calls.map(([payload]) => payload.d.channel_id)).toEqual(['voice-a', null, 'voice-a']);
        expect(session.connection.state.status).toBe(VoiceConnectionStatus.Signalling);
        expect(manager.getActiveChannelId('guild-a')).toBe('voice-a');
    });

    it('does not start a queued recovery after the voice connection has already become ready', async () => {
        vi.spyOn(console, 'info').mockImplementation(() => undefined);
        await manager.connect('guild-a', 'voice-a', {} as any);
        const ready = connection.state;
        const signalling = { status: VoiceConnectionStatus.Signalling };
        connection.state = signalling;
        connection.emit('stateChange', ready, signalling);
        connection.state = ready;
        connection.emit('stateChange', signalling, ready);
        await flushTransitions();

        expect(connection.configureNetworking).not.toHaveBeenCalled();
        expect(connection.destroy).not.toHaveBeenCalled();
    });

    it('cancels a fresh voice join when the user disconnects during recovery', async () => {
        vi.useFakeTimers();
        vi.spyOn(console, 'info').mockImplementation(() => undefined);
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        await manager.connect('guild-a', 'voice-a', {} as any);
        const replacement = createConnection(VoiceConnectionStatus.Signalling);
        joinMock.mockReturnValue(replacement);
        let waitingSignal: AbortSignal | undefined;
        entersStateMock.mockImplementationOnce((_target, _status, signal: AbortSignal) => {
            waitingSignal = signal;
            return new Promise((_resolve, reject) => {
                signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            });
        });

        connection.state.networking.emit('close', 4006);
        await flushTransitions();
        manager.disconnect('guild-a');
        await vi.advanceTimersByTimeAsync(120_000);

        expect(waitingSignal?.aborted).toBe(true);
        expect(joinMock).toHaveBeenCalledTimes(2);
        expect(replacement.destroy).toHaveBeenCalledOnce();
        expect(manager.getActiveChannelId('guild-a')).toBeUndefined();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('blocks voice joins only in the guild rate-limited by Discord until its cooldown expires', async () => {
        vi.useFakeTimers();
        const channel = { send: vi.fn().mockResolvedValue(undefined) } as any;
        await manager.connect('guild-a', 'voice-a', {} as any);
        manager.enqueue('guild-a', makeTrack('one'), channel);
        await flushTransitions();

        connection.state.networking.emit('close', 4021);
        expect(manager.getActiveChannelId('guild-a')).toBeUndefined();
        await expect(manager.connect('guild-a', 'voice-a', {} as any)).rejects.toMatchObject({
            name: VoiceConnectionRateLimitError.name, retryAfterMs: 60_000
        });
        expect(joinMock).toHaveBeenCalledTimes(1);

        const otherConnection = createConnection(VoiceConnectionStatus.Ready, 'voice-b');
        joinMock.mockReturnValueOnce(otherConnection);
        expect(await manager.connect('guild-b', 'voice-b', {} as any)).toBe(otherConnection);

        await vi.advanceTimersByTimeAsync(59_999);
        await expect(manager.connect('guild-a', 'voice-a', {} as any)).rejects.toMatchObject({
            name: VoiceConnectionRateLimitError.name, retryAfterMs: 1
        });
        await vi.advanceTimersByTimeAsync(1);
        connection = createConnection();
        joinMock.mockReturnValue(connection);
        expect(await manager.connect('guild-a', 'voice-a', {} as any)).toBe(connection);
    });

    it('reports the same Discord voice cooldown through /connect and /play for different users', async () => {
        vi.useFakeTimers();
        vi.spyOn(trackResolver, 'resolve').mockResolvedValue(makeTrack('requested'));
        const guildId = 'command-cooldown-guild';
        const createInteraction = (userId: string) => {
            const interaction = {
                guildId,
                guild: {
                    id: guildId,
                    members: { fetch: vi.fn().mockResolvedValue({ voice: { channelId: 'voice-a' } }) },
                    voiceAdapterCreator: {}
                },
                member: {},
                user: { id: userId },
                options: { getString: vi.fn().mockReturnValue('requested') },
                deferred: false,
                deferReply: vi.fn(async () => { interaction.deferred = true; }),
                editReply: vi.fn().mockResolvedValue(undefined)
            };
            return interaction;
        };

        await guildAudioSessionManager.connect(guildId, 'voice-a', {} as any);
        connection.state.networking.emit('close', 4021);
        vi.advanceTimersByTime(10_500);

        const connect = createInteraction('user-a');
        const play = createInteraction('user-b');
        await connectCommand.execute(connect as any);
        await playCommand.execute(play as any);

        const retry = expect.objectContaining({ content: expect.stringContaining('Try again in 50 seconds') });
        expect(connect.editReply).toHaveBeenCalledExactlyOnceWith(retry);
        expect(play.editReply).toHaveBeenCalledExactlyOnceWith(retry);
        expect(joinMock).toHaveBeenCalledTimes(1);
        vi.advanceTimersByTime(49_500);
    });

    it('clears a terminated call without applying a rate-limit cooldown', async () => {
        const channel = { send: vi.fn().mockResolvedValue(undefined) } as any;
        await manager.connect('guild-a', 'voice-a', {} as any);
        manager.enqueue('guild-a', makeTrack('one'), channel);
        await flushTransitions();

        connection.state.networking.emit('close', 4022);
        expect(manager.getActiveChannelId('guild-a')).toBeUndefined();
        expect(channel.send).toHaveBeenCalledWith(expect.objectContaining({
            content: expect.stringContaining('Voice call ended')
        }));

        connection = createConnection();
        player = createPlayer();
        joinMock.mockReturnValue(connection);
        playerFactoryMock.mockReturnValue(player);
        await expect(manager.connect('guild-a', 'voice-a', {} as any)).resolves.toBe(connection);
    });

    it('ignores networking closes from a session that has already been replaced', async () => {
        await manager.connect('guild-a', 'voice-a', {} as any);
        const staleNetworking = connection.state.networking as EventEmitter;
        manager.disconnect('guild-a');

        connection = createConnection();
        player = createPlayer();
        joinMock.mockReturnValue(connection);
        playerFactoryMock.mockReturnValue(player);
        await manager.connect('guild-a', 'voice-a', {} as any);

        staleNetworking.emit('close', 4021);

        expect(manager.getActiveChannelId('guild-a')).toBe('voice-a');
        expect(connection.destroy).not.toHaveBeenCalled();
    });

    it('observes each networking instance only once', async () => {
        await manager.connect('guild-a', 'voice-a', {} as any);
        const networking = connection.state.networking as EventEmitter;
        expect(networking.listenerCount('close')).toBe(1);

        const connecting = { status: VoiceConnectionStatus.Connecting, networking };
        connection.state = connecting;
        connection.emit('stateChange', {}, connecting);
        await flushTransitions();

        expect(networking.listenerCount('close')).toBe(1);
    });

    it('ignores nonterminal networking close codes', async () => {
        vi.spyOn(console, 'info').mockImplementation(() => undefined);
        await manager.connect('guild-a', 'voice-a', {} as any);
        connection.state.networking.emit('close', 4001);
        expect(manager.getActiveChannelId('guild-a')).toBe('voice-a');
    });

    it('disconnects an empty session after its initial inactivity timeout', async () => {
        vi.useFakeTimers();
        manager = createManager({
            inactivityTimeoutMs: 20,
            emptySessionTimeoutMs: 10
        });
        await manager.connect('guild-a', 'voice-a', {} as any);

        await vi.advanceTimersByTimeAsync(10);
        expect(manager.getActiveChannelId('guild-a')).toBeUndefined();
        expect(connection.destroy).toHaveBeenCalled();
    });

    it('cancels the initial timeout while playing and starts a fresh timeout when the queue ends', async () => {
        vi.useFakeTimers();
        manager = createManager({
            inactivityTimeoutMs: 20,
            emptySessionTimeoutMs: 10
        });
        const channel = { send: vi.fn().mockResolvedValue(undefined) } as any;
        await manager.connect('guild-a', 'voice-a', {} as any);
        manager.enqueue('guild-a', makeTrack('one'), channel);
        await flushTransitions();

        await vi.advanceTimersByTimeAsync(10);
        expect(manager.getActiveChannelId('guild-a')).toBe('voice-a');

        player.emit(AudioPlayerStatus.Idle);
        await flushTransitions();
        await vi.advanceTimersByTimeAsync(20);

        expect(manager.getActiveChannelId('guild-a')).toBeUndefined();
        expect(channel.send).toHaveBeenCalledWith(expect.objectContaining({
            content: expect.stringContaining('Disconnected after')
        }));
    });

    it('watchdog stops a track that never starts and falls back when stop returns false', async () => {
        const warnings = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
        vi.useFakeTimers();
        manager = createManager({
            trackStartupTimeoutMs: 10,
            trackStallTimeoutMs: 20,
            trackWatchdogIntervalMs: 5
        });
        const channel = { send: vi.fn().mockResolvedValue(undefined) } as any;
        player.play.mockImplementation(() => {
            player.state = { status: AudioPlayerStatus.Buffering };
        });
        player.stop.mockReturnValue(false);
        await manager.connect('guild-a', 'voice-a', {} as any);
        manager.enqueue('guild-a', makeTrack('one'), channel);
        await flushTransitions();

        await vi.advanceTimersByTimeAsync(10);
        await flushTransitions();
        expect(channel.send).toHaveBeenCalledWith(expect.objectContaining({
            content: expect.stringContaining('didn’t start in time')
        }));
        expect(resources.release).toHaveBeenCalledWith(expect.objectContaining({
            metadata: expect.objectContaining({ id: 'one' })
        }));
        expect(warnings.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
            expect.objectContaining({ event: 'audio.watchdog_stopped', guildId: 'guild-a', trackId: 'one', reason: 'Playback didn’t start in time' })
        ]);
        expect(info.mock.calls.map(([line]) => JSON.parse(line))).toEqual(expect.arrayContaining([
            expect.objectContaining({ event: 'audio.track_ended', trackId: 'one', started: false, reason: 'Playback didn’t start in time' })
        ]));
    });

    it('watchdog stops playback that stops making progress and lets idle release it', async () => {
        vi.useFakeTimers();
        manager = createManager({
            trackStartupTimeoutMs: 10,
            trackStallTimeoutMs: 10,
            trackWatchdogIntervalMs: 5
        });
        const channel = { send: vi.fn().mockResolvedValue(undefined) } as any;
        await manager.connect('guild-a', 'voice-a', {} as any);
        manager.enqueue('guild-a', makeTrack('one'), channel);
        await flushTransitions();
        const resource = resources.createTrackResource.mock.results[0]!.value;

        await vi.advanceTimersByTimeAsync(10);

        expect(player.stop).toHaveBeenCalledWith(true);
        expect(channel.send).toHaveBeenCalledWith(expect.objectContaining({
            content: expect.stringContaining('Playback stalled')
        }));
        expect(resources.release).not.toHaveBeenCalledWith(resource);

        player.emit(AudioPlayerStatus.Idle);
        await flushTransitions();
        expect(resources.release).toHaveBeenCalledWith(resource);
    });

    it('watchdog stops a track that stalls after entering a non-playing state', async () => {
        vi.useFakeTimers();
        manager = createManager({
            trackStartupTimeoutMs: 10,
            trackStallTimeoutMs: 10,
            trackWatchdogIntervalMs: 5
        });
        const channel = { send: vi.fn().mockResolvedValue(undefined) } as any;
        await manager.connect('guild-a', 'voice-a', {} as any);
        manager.enqueue('guild-a', makeTrack('one'), channel);
        await flushTransitions();
        const resource = resources.createTrackResource.mock.results[0]!.value;
        resource.playbackDuration = 1;
        await vi.advanceTimersByTimeAsync(5);

        player.state = { status: AudioPlayerStatus.Buffering };
        await vi.advanceTimersByTimeAsync(10);

        expect(player.stop).toHaveBeenCalledWith(true);
        expect(channel.send).toHaveBeenCalledWith(expect.objectContaining({
            content: expect.stringContaining('Playback stalled')
        }));
    });

    it('does not treat a voice outage as a stalled track', async () => {
        vi.useFakeTimers();
        vi.spyOn(console, 'info').mockImplementation(() => undefined);
        manager = createManager({
            trackStartupTimeoutMs: 10,
            trackStallTimeoutMs: 10,
            trackWatchdogIntervalMs: 5
        });
        await manager.connect('guild-a', 'voice-a', {} as any);
        manager.enqueue('guild-a', makeTrack('one'), null);
        await flushTransitions();
        const resource = resources.createTrackResource.mock.results[0]!.value;
        resource.playbackDuration = 1;
        await vi.advanceTimersByTimeAsync(5);

        const disconnected = {
            status: VoiceConnectionStatus.Disconnected,
            reason: VoiceConnectionDisconnectReason.WebSocketClose,
            closeCode: 4015
        };
        connection.state = disconnected;
        connection.emit('stateChange', {}, disconnected);
        player.state = { status: AudioPlayerStatus.AutoPaused };
        await vi.advanceTimersByTimeAsync(40);

        expect(player.stop).not.toHaveBeenCalled();
        expect(manager.getSnapshot('guild-a').current?.id).toBe('one');

        const ready = { status: VoiceConnectionStatus.Ready };
        connection.state = ready;
        connection.emit('stateChange', disconnected, ready);
        player.state = { status: AudioPlayerStatus.Playing };
        await vi.advanceTimersByTimeAsync(5);

        expect(player.stop).not.toHaveBeenCalled();

        resource.playbackDuration = 2;
        await vi.advanceTimersByTimeAsync(5);

        expect(player.stop).not.toHaveBeenCalled();
        expect(manager.getSnapshot('guild-a').current?.id).toBe('one');
    });

    it('watchdog stops a progressing track after its duration safety limit', async () => {
        vi.useFakeTimers();
        manager = createManager({
            trackStartupTimeoutMs: 10,
            trackStallTimeoutMs: 100_000,
            trackWatchdogIntervalMs: 20_000
        });
        const channel = { send: vi.fn().mockResolvedValue(undefined) } as any;
        await manager.connect('guild-a', 'voice-a', {} as any);
        manager.enqueue('guild-a', makeTrack('one', 1), channel);
        await flushTransitions();
        const resource = resources.createTrackResource.mock.results[0]!.value;

        for (let tick = 1; tick <= 4; tick++) {
            resource.playbackDuration = tick;
            await vi.advanceTimersByTimeAsync(20_000);
        }

        expect(player.stop).toHaveBeenCalledWith(true);
        expect(channel.send).toHaveBeenCalledWith(expect.objectContaining({
            content: expect.stringContaining('longer than expected')
        }));
    });
});
