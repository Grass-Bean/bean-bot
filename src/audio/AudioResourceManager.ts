import { createAudioResource, StreamType } from '@discordjs/voice';
import { Readable } from 'node:stream';
import type { AudioMetadata, BeanAudioResource, TrackMetadata } from './types.js';
import { ytDlpProcessManager, type YtDlpProcessClient, type YtDlpProcessFailure } from './YtDlpProcessManager.js';
import { logger, type LogFields } from '../utility/logger.js';
import { reportError, sanitizeErrorMessage } from '../utility/errorHandler.js';
import { ytDlpRuntimeArgs } from './ytDlpRuntime.js';

const failures = new WeakMap<BeanAudioResource, Error>();
const log = logger.child({ component: 'audio' }, { inheritContext: false });

export const getResourceFailure = (resource: BeanAudioResource): Error | undefined => failures.get(resource);

/** The library wraps stream errors without preserving their cause; key by resource. */
export function reportResourceFailure(resource: BeanAudioResource, error: Error, context: LogFields, event = 'audio.source_failed'): void {
    if (failures.has(resource)) return;
    failures.set(resource, error);
    reportError(log, event, 'Audio resource failed.', error, {
        ...context,
        trackId: resource.metadata?.id,
        title: resource.metadata?.title,
        requestedBy: resource.metadata?.kind === 'track' ? resource.metadata.requestedBy : undefined
    });
}

export interface AudioResourceManagerOptions {
    elevatorMusicPath?: string;
    processes?: YtDlpProcessClient;
}

export class AudioResourceManager {
    private readonly releasers = new WeakMap<BeanAudioResource, () => void>();
    private readonly releasedResources = new WeakSet<BeanAudioResource>();
    private readonly deliberatelyReleasedResources = new WeakSet<BeanAudioResource>();
    private readonly processes: YtDlpProcessClient;
    private readonly elevatorMusicPath?: string;

    public constructor(options: AudioResourceManagerOptions = {}) {
        this.processes = options.processes ?? ytDlpProcessManager;
        this.elevatorMusicPath = options.elevatorMusicPath;
    }

    public createTrackResource(metadata: TrackMetadata, context: LogFields = {}): BeanAudioResource {
        const ytProcess = this.processes.stream([
            '--ignore-config',
            ...ytDlpRuntimeArgs,
            '--no-playlist',
            '-q',
            '-f', 'bestaudio/best',
            '-o', '-',
            '--add-headers', 'User-Agent:Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
            '--extractor-args', 'youtube:player_client=default',
            '--',
            metadata.url
        ], context.phase === 'preload' ? 'background' : 'playback');

        let resource: BeanAudioResource | undefined;

        const describeFailure = (error: YtDlpProcessFailure) => {
            const safeSummary = sanitizeErrorMessage(error.message);
            return new Error(safeSummary, { cause: error });
        };

        const failResource = (error: Error) => {
            if (resource && this.deliberatelyReleasedResources.has(resource)) return;
            if (resource) reportResourceFailure(resource, error, { ...context, autoplay: metadata.autoplay ?? false });

            if (resource && !resource.playStream.destroyed) {
                resource.playStream.destroy(error);
            }
        };

        void ytProcess.completion.then(outcome => {
            if (outcome.status === 'failed') {
                failResource(Object.assign(describeFailure(outcome.error), {
                    exitCode: outcome.exitCode, signal: outcome.signal
                }));
            }
        });

        try {
            resource = createAudioResource<AudioMetadata>(ytProcess.stdout, {
                inputType: StreamType.Arbitrary,
                inlineVolume: true,
                metadata
            });
        } catch (error) {
            void ytProcess.stop();
            throw error;
        }

        this.register(resource, () => void ytProcess.stop());

        return resource;
    }

    public createElevatorResource(): BeanAudioResource {
        // 20 ms of signed 16-bit, 48 kHz stereo PCM per frame. The stream
        // produces silence on demand until the session releases the resource.
        const silence = () => new Readable({
            read() { this.push(Buffer.alloc(3840)); }
        });
        const resource = createAudioResource<AudioMetadata>(this.elevatorMusicPath ?? silence(), {
            ...(this.elevatorMusicPath ? {} : { inputType: StreamType.Raw }),
            inlineVolume: true,
            metadata: {
                kind: 'elevator',
                id: 'elevator',
                title: 'Elevator Music'
            }
        });

        resource.volume?.setVolume(0.5);
        this.register(resource);
        return resource;
    }

    public release(resource: BeanAudioResource | undefined): void {
        if (!resource) return;
        this.deliberatelyReleasedResources.add(resource);
        if (this.releasedResources.has(resource)) return;

        const release = this.releasers.get(resource);
        if (release) {
            release();
            return;
        }

        this.releasedResources.add(resource);
        if (!resource.playStream.destroyed) resource.playStream.destroy();
    }

    public isReleased(resource: BeanAudioResource): boolean {
        return this.releasedResources.has(resource);
    }

    private register(resource: BeanAudioResource, releaseSource?: () => void): void {
        const release = () => {
            if (this.releasedResources.has(resource)) return;

            this.releasedResources.add(resource);
            this.releasers.delete(resource);

            if (!resource.playStream.destroyed) resource.playStream.destroy();
            releaseSource?.();
        };

        this.releasers.set(resource, release);
        resource.playStream.once('close', release);
        resource.playStream.once('error', release);
    }

}

export const audioResourceManager = new AudioResourceManager();
