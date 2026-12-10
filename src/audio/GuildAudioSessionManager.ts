import {
    AudioPlayer,
    AudioPlayerStatus,
    createAudioPlayer,
    DiscordGatewayAdapterCreator,
    entersState,
    joinVoiceChannel,
    VoiceConnection,
    VoiceConnectionDisconnectReason,
    VoiceConnectionStatus
} from '@discordjs/voice';
import { escapeMarkdown, TextChannel, type MessageCreateOptions } from 'discord.js';
import { Deque, MAX_QUEUE_SIZE } from './Deque.js';
import { audioResourceManager, AudioResourceManager, getResourceFailure, reportResourceFailure } from './AudioResourceManager.js';
import { logger, getLogContextFields, type LogFields } from '../utility/logger.js';
import { reportError } from '../utility/errorHandler.js';
import { rateLimiter, type RateLimit } from '../utility/ratelimit.js';
import { AutoplayCoordinator, type AutoplaySessionState, type AutoplayTrackResolver } from './AutoplayCoordinator.js';
import { createNowPlayingEmbed } from './audioPresentation.js';
import { trackResolver } from './TrackResolver.js';
import { AutoplaySelector } from './AutoplaySelector.js';
import { VoiceRecoveryPolicy } from './VoiceRecoveryPolicy.js';
import type { AudioMetadata, BeanAudioResource, TrackMetadata } from './types.js';

const VOICE_CLOSE_CODE_DESCRIPTIONS: Readonly<Record<number, string>> = {
    4001: 'Unknown opcode',
    4002: 'Failed to decode payload',
    4003: 'Not authenticated',
    4004: 'Authentication failed',
    4005: 'Already authenticated',
    4006: 'Session no longer valid',
    4009: 'Session timeout',
    4011: 'Server not found',
    4012: 'Unknown protocol',
    4014: 'Disconnected',
    4015: 'Voice server crashed',
    4016: 'Unknown encryption mode',
    4017: 'E2EE/DAVE protocol required',
    4020: 'Bad request',
    4021: 'Disconnected: Rate limited',
    4022: 'Disconnected: Call terminated'
};

const TERMINAL_VOICE_CLOSE_CODES = new Set([4021, 4022]);
const INVALID_VOICE_SESSION_CLOSE_CODES = new Set([4006, 4009]);
const log = logger.child({ component: 'audio' }, { inheritContext: false });

export interface AudioQueueSnapshot {
    current?: AudioMetadata;
    pending: readonly TrackMetadata[];
}

export interface EnqueueResult {
    accepted: boolean;
    startsImmediately: boolean;
    position: number;
}

interface QueuedTrack {
    track: TrackMetadata;
    announcementChannel: TextChannel | null;
}

type VoiceRecoveryKind = 'transient' | 'external-disconnect';

interface VoiceRecovery {
    kind: VoiceRecoveryKind;
    controller: AbortController;
    promise: Promise<void>;
    interruptAttempt?: (error: Error) => void;
}

interface GuildAudioSession {
    guildId: string;
    channelId: string;
    connection: VoiceConnection;
    adapterCreator: DiscordGatewayAdapterCreator;
    needsFreshVoiceSession?: boolean;
    player: AudioPlayer;
    queue: Deque<QueuedTrack>;
    current?: BeanAudioResource;
    preload?: BeanAudioResource;
    inactivityTimer?: NodeJS.Timeout;
    trackWatchdog?: NodeJS.Timeout;
    announcementChannel: TextChannel | null;
    transition: Promise<void>;
    autoplay: AutoplaySessionState;
    recovery?: VoiceRecovery;
    hasBeenReady: boolean;
    advancePending: boolean;
    closing: boolean;
}

export interface GuildAudioSessionManagerOptions {
    resources?: AudioResourceManager;
    inactivityTimeoutMs?: number;
    connectionReadyTimeoutMs?: number;
    connectionRecoveryTimeoutMs?: number;
    emptySessionTimeoutMs?: number;
    trackStartupTimeoutMs?: number;
    trackStallTimeoutMs?: number;
    trackWatchdogIntervalMs?: number;
    externalDisconnectGraceTimeoutMs?: number;
    rateLimitCooldownMs?: number;
    rateLimiter?: RateLimit;
    autoplayResolver?: AutoplayTrackResolver;
    autoplaySelector?: AutoplaySelector;
    autoplayCoordinator?: AutoplayCoordinator;
    voiceRecoveryPolicy?: VoiceRecoveryPolicy;
}

export class VoiceConnectionRateLimitError extends Error {
    public constructor(public readonly retryAfterMs: number) {
        super('Discord voice connections are temporarily rate limited.');
        this.name = 'VoiceConnectionRateLimitError';
    }
}

export class GuildAudioSessionManager {
    private readonly sessions = new Map<string, GuildAudioSession>();
    private shuttingDown = false;
    private readonly startedResources = new WeakSet<BeanAudioResource>();
    private readonly endedResources = new WeakSet<BeanAudioResource>();
    private readonly endReasons = new WeakMap<BeanAudioResource, string>();
    private readonly observedNetworkingInstances = new WeakSet<object>();
    private readonly replacedConnections = new WeakSet<VoiceConnection>();
    private readonly resources: AudioResourceManager;
    private readonly inactivityTimeoutMs: number;
    private readonly connectionReadyTimeoutMs: number;
    private readonly emptySessionTimeoutMs: number;
    private readonly trackStartupTimeoutMs: number;
    private readonly trackStallTimeoutMs: number;
    private readonly trackWatchdogIntervalMs: number;
    private readonly externalDisconnectGraceTimeoutMs: number;
    private readonly rateLimitCooldownMs: number;
    private readonly rateLimiter: RateLimit;
    private readonly autoplayCoordinator: AutoplayCoordinator;
    private readonly voiceRecoveryPolicy: VoiceRecoveryPolicy;

    public constructor(options: GuildAudioSessionManagerOptions = {}) {
        this.resources = options.resources ?? audioResourceManager;
        this.inactivityTimeoutMs = options.inactivityTimeoutMs ?? 5 * 60 * 1000;
        this.connectionReadyTimeoutMs = options.connectionReadyTimeoutMs ?? 15_000;
        this.emptySessionTimeoutMs = options.emptySessionTimeoutMs ?? 10 * 60 * 1000;
        this.trackStartupTimeoutMs = options.trackStartupTimeoutMs ?? 20_000;
        this.trackStallTimeoutMs = options.trackStallTimeoutMs ?? 30_000;
        this.trackWatchdogIntervalMs = options.trackWatchdogIntervalMs ?? 5_000;
        this.externalDisconnectGraceTimeoutMs = options.externalDisconnectGraceTimeoutMs ?? 5_000;
        this.rateLimitCooldownMs = options.rateLimitCooldownMs ?? 60_000;
        this.rateLimiter = options.rateLimiter ?? rateLimiter;
        this.autoplayCoordinator = options.autoplayCoordinator ?? new AutoplayCoordinator({
            resolver: options.autoplayResolver ?? trackResolver,
            selector: options.autoplaySelector ?? new AutoplaySelector()
        });
        this.voiceRecoveryPolicy = options.voiceRecoveryPolicy ?? new VoiceRecoveryPolicy({
            attemptTimeoutMs: options.connectionRecoveryTimeoutMs
        });
    }

    public async connect(
        guildId: string,
        channelId: string,
        adapterCreator: DiscordGatewayAdapterCreator
    ): Promise<VoiceConnection> {
        if (this.shuttingDown) throw new Error('Audio service is shutting down.');
        const cooldownRemainingMs = this.rateLimiter.getTimeLeft(`voice:${guildId}`);
        if (cooldownRemainingMs !== undefined) {
            throw new VoiceConnectionRateLimitError(cooldownRemainingMs);
        }

        const existing = this.sessions.get(guildId);
        if (existing && !existing.closing) {
            this.syncSessionChannel(existing);
            if (existing.channelId !== channelId) {
                throw new Error(`Audio is already active in voice channel ${existing.channelId}.`);
            }
            const readyConnection = await this.awaitReady(existing);
            existing.hasBeenReady = true;
            return readyConnection;
        }

        const connection = joinVoiceChannel({
            channelId,
            guildId,
            adapterCreator,
            selfDeaf: true,
            selfMute: false
        });
        const player = createAudioPlayer();
        log.info('voice.connecting', 'Joining voice channel.', { guildId, voiceChannelId: channelId });
        const session: GuildAudioSession = {
            guildId,
            channelId,
            connection,
            adapterCreator,
            player,
            queue: new Deque<QueuedTrack>(),
            announcementChannel: null,
            transition: Promise.resolve(),
            autoplay: this.autoplayCoordinator.createState(),
            hasBeenReady: false,
            advancePending: false,
            closing: false
        };

        player.on(AudioPlayerStatus.Idle, () => {
            const endedResource = session.current;
            this.clearTrackWatchdog(session);
            void this.schedule(session, async () => {
                if (session.current !== endedResource) return;
                if (endedResource) {
                    this.releaseCurrent(session);
                } else if (!session.advancePending && session.queue.size() === 0) {
                    return;
                }
                await this.startNext(session);
            });
        });

        player.on('error', (error) => {
            const metadata = error.resource.metadata as AudioMetadata | null;
            const resource = error.resource as BeanAudioResource;
            this.endReasons.set(resource, 'failed');
            reportResourceFailure(resource, error, this.sessionFields(session), 'audio.player_failed');
            if (metadata?.kind === 'track') {
                this.notify(
                    session,
                    `⚠️ **Couldn’t play ${escapeMarkdown(metadata.title)}**\nSkipping to the next track.`
                );
            }
        });

        player.on('stateChange', (_oldState, newState) => {
            log.debug('audio.player_state', 'Audio player state changed.', { ...this.sessionFields(session), state: newState.status });
            if (newState.status === AudioPlayerStatus.Playing) this.logPlaybackStarted(session, newState.resource as BeanAudioResource);
        });
        this.observeConnection(session);
        connection.subscribe(player);
        this.sessions.set(guildId, session);

        try {
            const readyConnection = await this.awaitReady(session);
            if (!session.hasBeenReady) log.info('voice.ready', 'Voice connection ready.', this.sessionFields(session));
            session.hasBeenReady = true;
            this.scheduleInactivityDisconnect(session, this.emptySessionTimeoutMs);
            return readyConnection;
        } catch (error) {
            this.closeSession(session, true, 'connect_failed');
            throw error;
        }
    }

    private observeConnection(session: GuildAudioSession): void {
        const connection = session.connection;
        const isCurrent = () => session.connection === connection &&
            !session.closing && !this.replacedConnections.has(connection);

        connection.on('error', (error) => {
            if (!isCurrent()) return;
            reportError(log, 'voice.connection_error', 'Voice connection error.', error, { ...this.sessionFields(session) });
        });
        connection.on('stateChange', (oldState, newState) => {
            if (!isCurrent()) return;
            this.syncSessionChannel(session);
            log.debug('voice.state_changed', 'Voice state changed.', { ...this.sessionFields(session), oldState: oldState.status, state: newState.status });

            if (newState.status === VoiceConnectionStatus.Connecting) {
                this.observeNetworkingClose(session, newState.networking);
            }

            if (newState.status === VoiceConnectionStatus.Destroyed) {
                this.closeSession(session, false, 'connection_destroyed');
                return;
            }
            if (newState.status === VoiceConnectionStatus.Ready) {
                session.needsFreshVoiceSession = false;
                log.info('voice.ready', 'Voice connection ready.', this.sessionFields(session));
                if (session.recovery) log.info('voice.recovery_succeeded', 'Voice connection recovered.', { ...this.sessionFields(session), recoveryKind: session.recovery.kind });
                session.hasBeenReady = true;
                this.cancelRecovery(session);
                if (!session.current && (session.advancePending || session.queue.size() > 0)) {
                    void this.schedule(session, () => this.startNext(session));
                }
                return;
            }
            if (session.hasBeenReady) {
                let recoveryKind: VoiceRecoveryKind = 'transient';

                if (newState.status === VoiceConnectionStatus.Disconnected) {
                    const closeCode = newState.reason === VoiceConnectionDisconnectReason.WebSocketClose
                        ? newState.closeCode
                        : undefined;
                    const reason = VoiceConnectionDisconnectReason[newState.reason];
                    log.warn('voice.disconnected', 'Voice connection disconnected.', { ...this.sessionFields(session), reason, closeCode });

                    if (
                        newState.reason === VoiceConnectionDisconnectReason.Manual ||
                        newState.reason === VoiceConnectionDisconnectReason.EndpointRemoved ||
                        (
                            newState.reason === VoiceConnectionDisconnectReason.WebSocketClose &&
                            newState.closeCode === 4014
                        )
                    ) {
                        recoveryKind = 'external-disconnect';
                    }
                }

                // Let the library finish its state transition before replacing a connection.
                queueMicrotask(() => {
                    if (isCurrent()) void this.recoverConnection(session, recoveryKind);
                });
            }
        });

        const initialConnectionState = connection.state;
        if (
            initialConnectionState.status === VoiceConnectionStatus.Connecting ||
            initialConnectionState.status === VoiceConnectionStatus.Ready
        ) {
            this.observeNetworkingClose(session, initialConnectionState.networking);
        }
    }

    public getActiveChannelId(guildId: string): string | undefined {
        const session = this.sessions.get(guildId);
        if (!session || session.closing) return undefined;

        this.syncSessionChannel(session);
        return session.channelId;
    }

    public isQueueFull(guildId: string): boolean {
        const session = this.sessions.get(guildId);
        return Boolean(session && !session.closing && session.queue.size() >= MAX_QUEUE_SIZE);
    }

    public isAutoplayEnabled(guildId: string): boolean {
        const session = this.sessions.get(guildId);
        return Boolean(session && !session.closing && session.autoplay.enabled);
    }

    public setAutoplay(guildId: string, enabled: boolean): boolean {
        const session = this.sessions.get(guildId);
        if (!session || session.closing) return false;
        if (session.autoplay.enabled === enabled) return true;
        log.info('audio.autoplay_changed', 'Autoplay setting changed.', { ...this.sessionFields(session), enabled });

        if (!enabled) {
            this.autoplayCoordinator.disable(session.autoplay);
            if (!session.current) {
                void this.schedule(session, () => this.startNext(session));
            }
            return true;
        }

        this.autoplayCoordinator.enable(
            session.guildId,
            session.autoplay
        );
        if (session.current?.metadata.kind === 'elevator') {
            const elevator = session.current;
            session.player.stop();
            void this.schedule(session, async () => {
                if (session.current !== elevator) return;
                this.releaseCurrent(session);
                await this.startNext(session);
            });
        } else if (!session.current) {
            void this.schedule(session, () => this.startNext(session));
        }

        return true;
    }

    public enqueue(guildId: string, track: TrackMetadata, channel: TextChannel | null): EnqueueResult {
        const session = this.requireSession(guildId);
        const queueWasEmpty = session.queue.size() === 0;
        const currentKind = session.current?.metadata.kind;
        if (!session.queue.pushBack({ track, announcementChannel: channel })) {
            log.info('audio.queue_rejected', 'Queue is full.', { ...this.sessionFields(session), trackId: track.id });
            return { accepted: false, startsImmediately: false, position: MAX_QUEUE_SIZE };
        }

        this.autoplayCoordinator.cancelSelection(session.autoplay);
        const startsImmediately = queueWasEmpty && (!session.current || currentKind === 'elevator');

        this.clearInactivityTimer(session);
        const position = startsImmediately ? 0 : session.queue.size();
        log.info('audio.track_queued', 'Track added to queue.', { ...getLogContextFields(), ...this.sessionFields(session), trackId: track.id, title: track.title, requestedBy: track.requestedBy, position, startsImmediately });

        if (currentKind === 'elevator') {
            const stopped = session.player.stop();
            if (!stopped) {
                void this.schedule(session, async () => {
                    if (session.current?.metadata.kind !== 'elevator') return;
                    this.releaseCurrent(session);
                    await this.startNext(session);
                });
            }
        } else {
            void this.schedule(session, async () => {
                if (!session.current) {
                    await this.startNext(session);
                } else {
                    this.reconcilePreload(session);
                }
            });
        }

        return { accepted: true, startsImmediately, position };
    }

    public skip(guildId: string): boolean {
        const session = this.sessions.get(guildId);
        if (!session || session.closing || session.current?.metadata.kind !== 'track') return false;
        this.endReasons.set(session.current, 'skipped');
        const stopped = session.player.stop();
        if (!stopped && session.current) this.endReasons.delete(session.current);
        return stopped;
    }

    public disconnect(guildId: string, reason = 'requested'): boolean {
        const session = this.sessions.get(guildId);
        if (!session) return false;
        return this.closeSession(session, true, reason);
    }

    public shutdown(): void {
        this.shuttingDown = true;
        for (const session of [...this.sessions.values()]) this.closeSession(session, true, 'shutdown');
    }

    public getSnapshot(guildId: string): AudioQueueSnapshot {
        const session = this.sessions.get(guildId);
        if (!session) return { pending: [] };

        return {
            current: session.current ? { ...session.current.metadata } : undefined,
            pending: session.queue.toArray().map(({ track }) => ({ ...track }))
        };
    }

    private requireSession(guildId: string): GuildAudioSession {
        const session = this.sessions.get(guildId);
        if (!session || session.closing) {
            throw new Error(`No active audio session for guild ${guildId}.`);
        }
        return session;
    }

    private schedule(session: GuildAudioSession, operation: () => Promise<void>): Promise<void> {
        const scheduled = session.transition.then(async () => {
            if (session.closing) return;
            await operation();
        });

        session.transition = scheduled.catch((error) => {
            reportError(log, 'audio.transition_failed', 'Audio state transition failed.', error, { ...this.sessionFields(session) });
        });
        // Return the observed promise, so fire-and-forget callers cannot leak a rejection.
        return session.transition;
    }

    private async awaitReady(
        session: GuildAudioSession,
        timeoutOrSignal: number | AbortSignal = this.connectionReadyTimeoutMs
    ): Promise<VoiceConnection> {
        if (session.connection.state.status === VoiceConnectionStatus.Ready) {
            return session.connection;
        }

        return entersState(
            session.connection,
            VoiceConnectionStatus.Ready,
            timeoutOrSignal
        );
    }

    private async recoverConnection(
        session: GuildAudioSession,
        recoveryKind: VoiceRecoveryKind = 'transient'
    ): Promise<void> {
        if (session.closing || (
            session.connection.state.status === VoiceConnectionStatus.Ready && !session.needsFreshVoiceSession
        )) return;

        const existingRecovery = session.recovery;
        if (existingRecovery?.kind === recoveryKind) return existingRecovery.promise;

        existingRecovery?.controller.abort();

        const controller = new AbortController();
        const recovery: VoiceRecovery = {
            kind: recoveryKind,
            controller,
            promise: Promise.resolve()
        };
        session.recovery = recovery;

        recovery.promise = (async () => {
            try {
                if (recoveryKind === 'external-disconnect') {
                    await this.awaitRecoveryAttempt(
                        session,
                        controller.signal,
                        this.externalDisconnectGraceTimeoutMs
                    );
                } else {
                    const estimateMinutes = this.voiceRecoveryPolicy.estimatedDurationMinutes;
                    log.warn('voice.recovery_started', 'Voice connection interrupted; starting recovery.', { ...this.sessionFields(session), recoveryKind, maxAttempts: this.voiceRecoveryPolicy.maxAttempts, estimatedMinutes: estimateMinutes });
                    this.notify(
                        session,
                        `⚠️ **Voice connection interrupted**\n` +
                        `Reconnecting automatically. Retrying up to ` +
                        `${this.voiceRecoveryPolicy.maxAttempts} times over about ` +
                        `${estimateMinutes} minutes.`
                    );
                    await this.retryTransientRecovery(session, recovery, controller.signal);
                }
                this.syncSessionChannel(session);
                if (this.isRecoveryActive(session, recovery)) log.info('voice.recovery_succeeded', 'Voice connection recovered.', { ...this.sessionFields(session), recoveryKind });
            } catch (error) {
                if (
                    session.recovery !== recovery ||
                    this.sessions.get(session.guildId) !== session ||
                    session.closing
                ) return;

                if (recoveryKind === 'external-disconnect') {
                    log.info('voice.removed_externally', 'Voice connection removed externally; clearing session.', this.sessionFields(session));
                    this.notify(
                        session,
                        'ℹ️ **Disconnected from voice**\nThe audio session was cleared.'
                    );
                } else {
                    reportError(log, 'voice.recovery_failed', 'Voice recovery exhausted; clearing session.', error, { ...this.sessionFields(session) });
                    this.notify(session, '⚠️ **Voice connection lost**\nThe audio session was cleared.');
                }
                this.closeSession(session, true, recoveryKind === 'external-disconnect' ? 'external_disconnect' : 'recovery_exhausted');
            } finally {
                if (session.recovery === recovery) session.recovery = undefined;
            }
        })();

        return recovery.promise;
    }

    private async retryTransientRecovery(
        session: GuildAudioSession,
        recovery: VoiceRecovery,
        signal: AbortSignal
    ): Promise<void> {
        await this.voiceRecoveryPolicy.recover(
            signal,
            async ({ attempt, maxAttempts, signal: attemptSignal }) => {
                if (!this.isRecoveryActive(session, recovery)) return;
                const freshSession = session.needsFreshVoiceSession === true;
                if (freshSession) {
                    this.replaceVoiceConnection(session);
                } else {
                    // Socket retries are sufficient while the session remains valid.
                    session.connection.configureNetworking();
                }
                const connection = session.connection;
                const state = session.connection.state;
                if (!freshSession && state.status !== VoiceConnectionStatus.Connecting) {
                    throw new Error('No voice server endpoint is available for recovery.');
                }
                const networking = state.status === VoiceConnectionStatus.Connecting ? state.networking : undefined;
                const invalidation = new AbortController();
                const interruptAttempt = (error: Error) => invalidation.abort(error);
                recovery.interruptAttempt = interruptAttempt;
                log.info('voice.recovery_attempt', 'Attempting voice recovery.', { ...this.sessionFields(session), attempt, maxAttempts, freshSession });
                try {
                    await this.awaitReady(session, AbortSignal.any([attemptSignal, invalidation.signal]));
                    session.needsFreshVoiceSession = false;
                } catch (error) {
                    const currentState = session.connection.state;
                    if (
                        this.isRecoveryActive(session, recovery) &&
                        session.connection === connection &&
                        currentState.status === VoiceConnectionStatus.Connecting &&
                        (freshSession || currentState.networking === networking)
                    ) {
                        currentState.networking.destroy();
                    }
                    if (invalidation.signal.aborted) throw invalidation.signal.reason;
                    throw error;
                } finally {
                    if (recovery.interruptAttempt === interruptAttempt) recovery.interruptAttempt = undefined;
                }
            },
            {
                onBackoff: (attempt, delayMs) => {
                    log.info('voice.recovery_backoff', 'Waiting before voice recovery attempt.', { ...this.sessionFields(session), attempt, delayMs });
                },
                onFailure: (attempt, error) => {
                    reportError(log, 'voice.recovery_attempt_failed', 'Voice recovery attempt failed.', error, { ...this.sessionFields(session), attempt, maxAttempts: this.voiceRecoveryPolicy.maxAttempts }, 'warn');
                }
            }
        );
    }

    private replaceVoiceConnection(session: GuildAudioSession): void {
        const oldConnection = session.connection;
        this.syncSessionChannel(session);
        const joinConfig = { ...oldConnection.joinConfig, channelId: session.channelId };
        // Destroying the old connection must not dispose the audio session.
        this.replacedConnections.add(oldConnection);
        if (oldConnection.state.status !== VoiceConnectionStatus.Destroyed) oldConnection.destroy();
        session.connection = joinVoiceChannel({
            ...joinConfig,
            guildId: session.guildId,
            adapterCreator: session.adapterCreator
        });
        this.observeConnection(session);
        session.connection.subscribe(session.player);
        log.info('voice.session_rejoining', 'Joining voice with a fresh session.', this.sessionFields(session));
    }

    private async awaitRecoveryAttempt(
        session: GuildAudioSession,
        recoverySignal: AbortSignal,
        timeoutMs: number
    ): Promise<void> {
        const attemptController = new AbortController();
        const abortAttempt = () => attemptController.abort();
        recoverySignal.addEventListener('abort', abortAttempt, { once: true });

        const timeout = setTimeout(abortAttempt, timeoutMs);
        timeout.unref();

        try {
            await this.awaitReady(session, attemptController.signal);
        } finally {
            clearTimeout(timeout);
            recoverySignal.removeEventListener('abort', abortAttempt);
        }
    }

    private isRecoveryActive(session: GuildAudioSession, recovery: VoiceRecovery): boolean {
        return (
            session.recovery === recovery &&
            this.sessions.get(session.guildId) === session &&
            !session.closing
        );
    }

    private observeNetworkingClose(
        session: GuildAudioSession,
        networking: object & {
            prependOnceListener(event: 'close', listener: (code: number) => void): unknown;
        }
    ): void {
        if (this.observedNetworkingInstances.has(networking)) return;
        this.observedNetworkingInstances.add(networking);
        const connection = session.connection;

        // Run before @discordjs/voice's close listener so terminal close codes do
        // not trigger the library's generic rejoin path.
        networking.prependOnceListener('close', (code) => {
            if (
                this.sessions.get(session.guildId) !== session || session.closing ||
                session.connection !== connection || this.replacedConnections.has(connection) ||
                !('networking' in connection.state) || connection.state.networking !== networking
            ) return;

            const description = VOICE_CLOSE_CODE_DESCRIPTIONS[code] ?? 'Unknown voice close code';
            log.info('voice.websocket_closed', 'Voice WebSocket closed.', { ...this.sessionFields(session), closeCode: code, description });

            if (INVALID_VOICE_SESSION_CLOSE_CODES.has(code)) {
                session.needsFreshVoiceSession = true;
                session.recovery?.interruptAttempt?.(new Error(`Voice session rejected by Discord (${code}: ${description}).`));
                if (session.hasBeenReady) {
                    queueMicrotask(() => {
                        if (session.connection === connection && !session.closing) void this.recoverConnection(session);
                    });
                }
                return;
            }

            if (!TERMINAL_VOICE_CLOSE_CODES.has(code)) return;

            if (code === 4021) {
                this.rateLimiter.setLimit(`voice:${session.guildId}`, this.rateLimitCooldownMs);
                log.warn('voice.cooldown_started', 'Voice connection cooldown started.', {
                    guildId: session.guildId, retryAfterMs: this.rateLimitCooldownMs
                });
            }

            const notification = code === 4021
                ? '⚠️ **Discord rate-limited voice**\nThe audio session was cleared.'
                : 'ℹ️ **Voice call ended**\nThe audio session was cleared.';
            this.notify(session, notification);
            this.closeSession(session, true, code === 4021 ? 'voice_rate_limited' : 'call_terminated');
        });
    }

    private syncSessionChannel(session: GuildAudioSession): void {
        const channelId = session.connection.joinConfig.channelId;
        if (channelId) session.channelId = channelId;
    }

    private cancelRecovery(session: GuildAudioSession): void {
        const recovery = session.recovery;
        session.recovery = undefined;
        recovery?.controller.abort();
    }

    private closeSession(session: GuildAudioSession, destroyConnection: boolean, reason = 'closed'): boolean {
        if (session.closing) return false;

        session.closing = true;
        session.advancePending = false;
        log.info('audio.session_closed', 'Audio session closed.', { ...this.sessionFields(session), reason });
        if (session.current) this.endReasons.set(session.current, reason);
        if (this.sessions.get(session.guildId) === session) {
            this.sessions.delete(session.guildId);
        }
        this.clearInactivityTimer(session);
        this.clearTrackWatchdog(session);
        this.cancelRecovery(session);
        this.autoplayCoordinator.dispose(session.autoplay);

        session.player.removeAllListeners();
        session.player.stop(true);
        this.releaseCurrent(session);
        this.releasePreload(session);
        session.queue = new Deque<QueuedTrack>();

        if (destroyConnection && session.connection.state.status !== VoiceConnectionStatus.Destroyed) {
            session.connection.destroy();
        }
        return true;
    }

    private async startNext(session: GuildAudioSession): Promise<void> {
        if (session.closing || session.current) return;
        session.advancePending = true;
        if (session.connection.state.status !== VoiceConnectionStatus.Ready) return;
        this.clearTrackWatchdog(session);

        while (!session.closing) {
            if (session.current || session.connection.state.status !== VoiceConnectionStatus.Ready) return;
            const queuedTrack = session.queue.popFront();
            if (!queuedTrack) {
                if (session.autoplay.enabled) {
                    if (await this.startAutoplay(session)) return;
                    if (session.closing || session.current || session.connection.state.status !== VoiceConnectionStatus.Ready) return;
                    if (session.queue.size() > 0) continue;
                }
                session.advancePending = false;
                this.startElevatorMusic(session);
                return;
            }

            this.clearInactivityTimer(session);
            const { track, announcementChannel } = queuedTrack;
            session.announcementChannel = announcementChannel;

            try {
                this.submitTrack(session, track, this.takePreload(session, track));
                session.advancePending = false;
            } catch (error) {
                reportError(log, 'audio.track_submit_failed', 'Failed to submit track to audio player.', error, { ...this.sessionFields(session), trackId: track.id, title: track.title });
                this.notify(
                    session,
                    `⚠️ **Couldn’t play ${escapeMarkdown(track.title)}**\nSkipping to the next track.`
                );
                continue;
            }
            this.reconcilePreload(session);
            return;
        }
    }

    private async startAutoplay(session: GuildAudioSession): Promise<boolean> {
        if (
            !session.autoplay.enabled ||
            !this.autoplayCoordinator.hasPlaybackHistory(session.autoplay) ||
            session.closing ||
            session.current
        ) return false;

        try {
            const track = await this.autoplayCoordinator.selectNext(
                session.guildId,
                session.autoplay,
                () => !session.closing && !session.current && session.queue.size() === 0 &&
                    session.connection.state.status === VoiceConnectionStatus.Ready
            );
            if (!track || session.closing || session.current || session.queue.size() > 0 ||
                session.connection.state.status !== VoiceConnectionStatus.Ready) return false;

            this.submitTrack(session, track);
            session.advancePending = false;
            return true;
        } catch (error) {
            if (!session.closing) {
                reportError(log, 'audio.autoplay_start_failed', 'Failed to start autoplay.', error, { ...this.sessionFields(session) });
            }
            return false;
        }
    }

    private submitTrack(
        session: GuildAudioSession,
        track: TrackMetadata,
        preloadedResource?: BeanAudioResource
    ): void {
        const resource = preloadedResource ?? this.resources.createTrackResource(track, this.sessionFields(session));
        session.current = resource;

        try {
            log.info('audio.track_submitted', 'Track submitted to audio player.', {
                ...this.sessionFields(session), trackId: track.id, title: track.title, autoplay: track.autoplay ?? false
            });
            session.player.play(resource);
            // Keep the elevator inactivity deadline until a track is accepted by the player.
            this.clearInactivityTimer(session);
            this.startTrackWatchdog(session, resource);
        } catch (error) {
            if (session.current === resource) {
                this.clearTrackWatchdog(session);
                this.endReasons.set(resource, 'failed');
                this.releaseCurrent(session);
            }
            throw error;
        }
    }

    private takePreload(session: GuildAudioSession, track: TrackMetadata): BeanAudioResource | undefined {
        const preload = session.preload;
        session.preload = undefined;
        if (!preload) return undefined;

        if (
            preload.metadata.kind === 'track' &&
            preload.metadata.id === track.id &&
            !this.resources.isReleased(preload)
        ) {
            return preload;
        }

        this.resources.release(preload);
        return undefined;
    }

    private reconcilePreload(session: GuildAudioSession): void {
        const nextQueuedTrack = session.queue.peekFront();
        const currentPreload = session.preload;

        if (!nextQueuedTrack) {
            this.releasePreload(session);
            return;
        }

        const { track: nextTrack } = nextQueuedTrack;

        if (
            currentPreload?.metadata.kind === 'track' &&
            currentPreload.metadata.id === nextTrack.id &&
            !this.resources.isReleased(currentPreload)
        ) {
            return;
        }

        this.releasePreload(session);
        try {
            log.debug('audio.preload_started', 'Preloading next track.', { ...this.sessionFields(session), trackId: nextTrack.id });
            session.preload = this.resources.createTrackResource(nextTrack, { ...this.sessionFields(session), phase: 'preload' });
        } catch (error) {
            session.preload = undefined;
            reportError(log, 'audio.preload_failed', 'Failed to preload track.', error, { ...this.sessionFields(session), trackId: nextTrack.id, title: nextTrack.title });
        }
    }

    private startElevatorMusic(session: GuildAudioSession): void {
        if (session.closing || session.current) return;

        this.clearTrackWatchdog(session);
        this.releasePreload(session);

        try {
            const elevatorResource = this.resources.createElevatorResource();
            session.current = elevatorResource;
            session.player.play(elevatorResource);
        } catch (error) {
            reportError(log, 'audio.elevator_failed', 'Failed to play elevator music.', error, { ...this.sessionFields(session) });
        }

        if (!session.inactivityTimer) {
            this.notify(
                session,
                '⏱️ **Queue finished**\nDisconnecting in 5 minutes if nothing else is added.'
            );
            this.scheduleInactivityDisconnect(
                session,
                this.inactivityTimeoutMs,
                '🔌 **Disconnected after 5 minutes of inactivity.**'
            );
        }
    }

    private clearInactivityTimer(session: GuildAudioSession): void {
        if (!session.inactivityTimer) return;
        clearTimeout(session.inactivityTimer);
        session.inactivityTimer = undefined;
    }

    private scheduleInactivityDisconnect(
        session: GuildAudioSession,
        timeoutMs: number,
        disconnectMessage?: string
    ): void {
        if (session.inactivityTimer) return;

        session.inactivityTimer = setTimeout(() => {
            session.inactivityTimer = undefined;
            if (this.sessions.get(session.guildId) !== session) return;
            if (disconnectMessage) this.notify(session, disconnectMessage);
            this.disconnect(session.guildId, 'inactivity');
        }, timeoutMs);
        session.inactivityTimer.unref();
    }

    private startTrackWatchdog(session: GuildAudioSession, resource: BeanAudioResource): void {
        if (resource.metadata.kind !== 'track') return;

        this.clearTrackWatchdog(session);

        let startedAt = Date.now();
        const maximumPlaybackMs = resource.metadata.duration === undefined
            ? undefined
            : Math.max(60_000, Math.ceil(resource.metadata.duration * 1_500) + 30_000);
        let playbackStartedAt: number | undefined;
        let lastPlaybackDuration = 0;
        let lastProgressAt = startedAt;
        let unavailableSince: number | undefined;

        const watchdog = setInterval(() => {
            if (session.closing || session.current !== resource) {
                this.clearTrackWatchdog(session, watchdog);
                return;
            }

            const now = Date.now();
            if (session.connection.state.status !== VoiceConnectionStatus.Ready) {
                unavailableSince ??= now;
                return;
            }
            if (unavailableSince !== undefined) {
                const unavailableMs = now - unavailableSince;
                startedAt += unavailableMs;
                if (playbackStartedAt !== undefined) playbackStartedAt += unavailableMs;
                lastProgressAt += unavailableMs;
                unavailableSince = undefined;
            }
            if (session.player.state.status !== AudioPlayerStatus.Playing) {
                if (!playbackStartedAt && now - startedAt >= this.trackStartupTimeoutMs) {
                    this.stopWatchedTrack(session, resource, 'Playback didn’t start in time');
                } else if (playbackStartedAt && now - lastProgressAt >= this.trackStallTimeoutMs) {
                    this.stopWatchedTrack(session, resource, 'Playback stalled');
                }
                return;
            }

            if (!playbackStartedAt) {
                playbackStartedAt = now;
                this.logPlaybackStarted(session, resource);
            }
            if (resource.playbackDuration > lastPlaybackDuration) {
                lastPlaybackDuration = resource.playbackDuration;
                lastProgressAt = now;
            } else if (now - lastProgressAt >= this.trackStallTimeoutMs) {
                this.stopWatchedTrack(session, resource, 'Playback stalled');
                return;
            }

            if (maximumPlaybackMs !== undefined && now - playbackStartedAt >= maximumPlaybackMs) {
                this.stopWatchedTrack(session, resource, 'Playback ran longer than expected');
            }
        }, this.trackWatchdogIntervalMs);
        watchdog.unref();
        session.trackWatchdog = watchdog;
    }

    private stopWatchedTrack(
        session: GuildAudioSession,
        resource: BeanAudioResource,
        reason: string
    ): void {
        if (session.closing || session.current !== resource) return;

        this.clearTrackWatchdog(session);
        this.endReasons.set(resource, reason);
        log.warn('audio.watchdog_stopped', 'Watchdog stopped track.', { ...this.sessionFields(session), trackId: resource.metadata.id, title: resource.metadata.title, reason, playbackDurationMs: resource.playbackDuration });
        const title = resource.metadata.kind === 'track'
            ? ` **${escapeMarkdown(resource.metadata.title)}**`
            : '';
        this.notify(session, `⚠️ **${reason}**\nSkipped${title}.`);
        if (session.player.stop(true)) return;

        void this.schedule(session, async () => {
            if (session.current !== resource) return;
            this.releaseCurrent(session);
            await this.startNext(session);
        });
    }

    private releaseCurrent(session: GuildAudioSession): void {
        const resource = session.current;
        if (resource?.metadata.kind === 'track' && !this.endedResources.has(resource)) {
            this.endedResources.add(resource);
            log.info('audio.track_ended', 'Track ended.', {
                ...this.sessionFields(session), trackId: resource.metadata.id, title: resource.metadata.title,
                reason: getResourceFailure(resource) ? 'failed' : this.endReasons.get(resource) ?? 'finished',
                playbackDurationMs: resource.playbackDuration, started: this.startedResources.has(resource)
            });
        }
        this.resources.release(session.current);
        session.current = undefined;
    }

    private releasePreload(session: GuildAudioSession): void {
        this.resources.release(session.preload);
        session.preload = undefined;
    }

    private clearTrackWatchdog(session: GuildAudioSession, expected?: NodeJS.Timeout): void {
        if (!session.trackWatchdog || (expected && session.trackWatchdog !== expected)) return;
        clearInterval(session.trackWatchdog);
        session.trackWatchdog = undefined;
    }

    private notify(session: GuildAudioSession, message: string | MessageCreateOptions): void {
        const payload: MessageCreateOptions = typeof message === 'string'
            ? { content: message, allowedMentions: { parse: [] } }
            : { ...message, allowedMentions: { parse: [] } };

        void session.announcementChannel?.send(payload).catch((error) => {
            reportError(log, 'audio.notification_failed', 'Failed to send audio notification.', error, { ...this.sessionFields(session) });
        });
    }

    private sessionFields(session: GuildAudioSession): LogFields {
        return { guildId: session.guildId, voiceChannelId: session.channelId, queueSize: session.queue.size() };
    }

    private logPlaybackStarted(session: GuildAudioSession, resource: BeanAudioResource): void {
        if (session.closing || session.current !== resource || resource.metadata.kind !== 'track' || this.startedResources.has(resource)) return;
        this.startedResources.add(resource);
        log.info('audio.track_started', 'Audio playback started.', { ...this.sessionFields(session), trackId: resource.metadata.id, title: resource.metadata.title, autoplay: resource.metadata.autoplay ?? false });
        try {
            this.autoplayCoordinator.recordStartedTrack(session.guildId, session.autoplay, resource.metadata);
        } catch (error) {
            reportError(log, 'autoplay.history_failed', 'Failed to record started playback.', error, this.sessionFields(session));
        }
        try {
            this.notify(session, { embeds: [createNowPlayingEmbed(resource.metadata, session.queue.size())] });
        } catch (error) {
            reportError(log, 'audio.notification_failed', 'Failed to create or send audio notification.', error, this.sessionFields(session));
        }
    }

}

export const guildAudioSessionManager = new GuildAudioSessionManager();
