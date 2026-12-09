import {
    spawn,
    type ChildProcessWithoutNullStreams
} from 'child_process';
import type { Readable } from 'node:stream';

const MAX_TIMER_MS = 2_147_483_647;
const MAX_CAPTURE_BYTES = 16 * 1024 * 1024;
const CHILD_ENV_KEYS = [
    'PATH', 'SYSTEMROOT', 'WINDIR', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR',
    'HOME', 'USERPROFILE', 'LANG', 'LC_ALL', 'LC_CTYPE', 'SSL_CERT_FILE', 'SSL_CERT_DIR'
] as const;

function extractorEnvironment(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const key of CHILD_ENV_KEYS) {
        const value = process.env[key];
        if (value !== undefined) env[key] = value;
    }
    return env;
}

export type YtDlpProcessErrorCode =
    | 'SPAWN_FAILURE'
    | 'PROCESS_FAILURE'
    | 'STDOUT_FAILURE'
    | 'STDERR_FAILURE'
    | 'TIMEOUT'
    | 'CANCELLED'
    | 'BUSY'
    | 'OUTPUT_LIMIT';

export interface YtDlpProcessFailure extends Error {
    readonly code: YtDlpProcessErrorCode;
    readonly stderr: Buffer;
}

export interface YtDlpProcessManagerOptions {
    command?: string;
    commandArgs?: readonly string[];
    forceKillTimeoutMs?: number;
    maxStderrBytes?: number;
    maxProcesses?: number;
    reservedPlaybackSlots?: number;
    onStuckProcess?: () => void;
}

export interface YtDlpCollectOptions {
    signal?: AbortSignal;
    timeoutMs: number;
    maxStdoutBytes: number;
}

export interface YtDlpCollectedOutput {
    stdout: Buffer;
    stderr: Buffer;
}

export interface YtDlpProcessExit {
    exitCode: number | null;
    signal: NodeJS.Signals | null;
    stderr: Buffer;
}

export type YtDlpProcessOutcome =
    | ({ status: 'succeeded' | 'stopped' } & YtDlpProcessExit)
    | {
        status: 'failed';
        exitCode: number | null;
        signal: NodeJS.Signals | null;
        error: YtDlpProcessFailure;
    };

export interface YtDlpStreamHandle {
    readonly stdout: Readable;
    readonly completion: Promise<YtDlpProcessOutcome>;
    stop(): Promise<void>;
}

export interface YtDlpProcessClient {
    collect(
        args: readonly string[],
        options: YtDlpCollectOptions
    ): Promise<YtDlpCollectedOutput>;
    stream(args: readonly string[], purpose?: 'playback' | 'background'): YtDlpStreamHandle;
}

export class YtDlpProcessError extends Error implements YtDlpProcessFailure {
    public constructor(
        message: string,
        public readonly code: YtDlpProcessErrorCode,
        public readonly stderr: Buffer = Buffer.alloc(0),
        options?: ErrorOptions
    ) {
        super(message, options);
        this.name = 'YtDlpProcessError';
    }
}

const requireIntegerOption = (name: string, value: number, maximum: number): number => {
    if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) {
        throw new RangeError(`${name} must be an integer between 1 and ${maximum}.`);
    }

    return value;
};

const asError = (value: unknown): Error => (
    value instanceof Error ? value : new Error(String(value))
);

const appendTail = (current: Buffer, chunk: Buffer, maximumBytes: number): Buffer => {
    if (chunk.length >= maximumBytes) return Buffer.from(chunk.subarray(-maximumBytes));
    if (current.length + chunk.length <= maximumBytes) return Buffer.concat([current, chunk]);

    const retainedBytes = maximumBytes - chunk.length;
    return Buffer.concat([current.subarray(current.length - retainedBytes), chunk]);
};

export class YtDlpProcessManager implements YtDlpProcessClient {
    private readonly command: string;
    private readonly commandArgs: readonly string[];
    private readonly forceKillTimeoutMs: number;
    private readonly maxStderrBytes: number;
    private readonly maxProcesses: number;
    private readonly reservedPlaybackSlots: number;
    private readonly onStuckProcess: () => void;
    private activeProcesses = 0;
    private backgroundProcesses = 0;
    private shuttingDown = false;
    private readonly activeStops = new Set<() => Promise<void>>();

    public constructor(options: YtDlpProcessManagerOptions = {}) {
        this.command = options.command ?? 'yt-dlp';
        this.commandArgs = [...(options.commandArgs ?? [])];
        this.maxProcesses = requireIntegerOption('maxProcesses', options.maxProcesses ?? 12, 1000);
        this.reservedPlaybackSlots = requireIntegerOption('reservedPlaybackSlots', options.reservedPlaybackSlots ?? 4, this.maxProcesses);
        this.onStuckProcess = options.onStuckProcess ?? (() => {
            console.error('yt-dlp did not close after termination; exiting for supervisor restart.');
            process.exit(1);
        });
        this.forceKillTimeoutMs = requireIntegerOption(
            'forceKillTimeoutMs',
            options.forceKillTimeoutMs ?? 2_000,
            MAX_TIMER_MS
        );
        this.maxStderrBytes = requireIntegerOption(
            'maxStderrBytes',
            options.maxStderrBytes ?? 8_000,
            MAX_CAPTURE_BYTES
        );

        if (!this.command.trim()) throw new TypeError('command must not be empty.');
        if (!this.commandArgs.every(argument => typeof argument === 'string')) {
            throw new TypeError('commandArgs must contain only strings.');
        }
    }

    public async collect(
        args: readonly string[],
        options: YtDlpCollectOptions
    ): Promise<YtDlpCollectedOutput> {
        const timeoutMs = requireIntegerOption('timeoutMs', options.timeoutMs, MAX_TIMER_MS);
        const maxStdoutBytes = requireIntegerOption(
            'maxStdoutBytes',
            options.maxStdoutBytes,
            MAX_CAPTURE_BYTES
        );

        if (options.signal?.aborted) {
            throw new YtDlpProcessError('yt-dlp operation was cancelled.', 'CANCELLED');
        }

        const handle = this.stream(args, 'background');

        return new Promise<YtDlpCollectedOutput>((resolve, reject) => {
            const stdoutChunks: Buffer[] = [];
            let stdoutBytes = 0;
            let settled = false;
            let timeout: NodeJS.Timeout | undefined;

            const clearSettlementHandlers = () => {
                if (timeout) {
                    clearTimeout(timeout);
                    timeout = undefined;
                }
                options.signal?.removeEventListener('abort', handleAbort);
                handle.stdout.off('data', handleData);
            };

            const rejectAndStop = (error: YtDlpProcessError) => {
                if (settled) return;
                settled = true;
                clearSettlementHandlers();
                reject(error);
                void handle.stop();
            };

            const handleAbort = () => {
                rejectAndStop(new YtDlpProcessError(
                    'yt-dlp operation was cancelled.',
                    'CANCELLED'
                ));
            };

            const handleData = (value: Buffer | string) => {
                if (settled) return;

                const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
                stdoutBytes += chunk.length;
                if (stdoutBytes > maxStdoutBytes) {
                    rejectAndStop(new YtDlpProcessError(
                        'yt-dlp output exceeded the configured size limit.',
                        'OUTPUT_LIMIT'
                    ));
                    return;
                }

                stdoutChunks.push(chunk);
            };

            handle.stdout.on('data', handleData);
            void handle.completion.then(outcome => {
                if (settled) return;
                settled = true;
                clearSettlementHandlers();

                if (outcome.status === 'failed') {
                    reject(outcome.error);
                    return;
                }
                if (outcome.status === 'stopped') {
                    reject(new YtDlpProcessError(
                        'yt-dlp stopped before completing.',
                        'PROCESS_FAILURE',
                        outcome.stderr
                    ));
                    return;
                }

                resolve({
                    stdout: Buffer.concat(stdoutChunks, stdoutBytes),
                    stderr: outcome.stderr
                });
            });

            timeout = setTimeout(() => {
                rejectAndStop(new YtDlpProcessError(
                    'yt-dlp operation timed out.',
                    'TIMEOUT'
                ));
            }, timeoutMs);
            timeout.unref();

            options.signal?.addEventListener('abort', handleAbort, { once: true });
            if (options.signal?.aborted) handleAbort();
        });
    }

    public stream(args: readonly string[], purpose: 'playback' | 'background' = 'playback'): YtDlpStreamHandle {
        if (!args.every(argument => typeof argument === 'string')) {
            throw new TypeError('args must contain only strings.');
        }

        // Admission has no waiting queue: reject immediately when full. This
        // also prevents metadata and speculative preloads occupying playback slots.
        if (this.shuttingDown || this.activeProcesses >= this.maxProcesses ||
            (purpose === 'background' && this.backgroundProcesses >= this.maxProcesses - this.reservedPlaybackSlots)) {
            throw new YtDlpProcessError('Media service is busy. Please try again shortly.', 'BUSY');
        }
        this.activeProcesses++;
        if (purpose === 'background') this.backgroundProcesses++;

        let child: ChildProcessWithoutNullStreams;
        try {
            child = spawn(
                this.command,
                [...this.commandArgs, ...args],
                { windowsHide: true, env: extractorEnvironment() }
            );
        } catch (error) {
            this.activeProcesses--;
            if (purpose === 'background') this.backgroundProcesses--;
            const cause = asError(error);
            throw new YtDlpProcessError(
                `Failed to start yt-dlp: ${cause.message}`,
                'SPAWN_FAILURE',
                Buffer.alloc(0),
                { cause }
            );
        }

        let stderr: Buffer = Buffer.alloc(0);
        let stopRequested = false;
        let processClosed = false;
        let outcomeSettled = false;
        let forceKillTimer: NodeJS.Timeout | undefined;
        let stuckTimer: NodeJS.Timeout | undefined;
        let resolveCompletion!: (outcome: YtDlpProcessOutcome) => void;
        let resolveClosed!: () => void;

        const completion = new Promise<YtDlpProcessOutcome>(resolve => {
            resolveCompletion = resolve;
        });
        const closed = new Promise<void>(resolve => {
            resolveClosed = resolve;
        });

        const hasExited = () => (
            processClosed || child.exitCode !== null || child.signalCode !== null
        );

        const clearForceKillTimer = () => {
            if (!forceKillTimer) return;
            clearTimeout(forceKillTimer);
            forceKillTimer = undefined;
        };

        const settle = (outcome: YtDlpProcessOutcome) => {
            if (outcomeSettled) return;
            outcomeSettled = true;
            resolveCompletion(outcome);
        };

        const createFailure = (
            message: string,
            code: YtDlpProcessErrorCode,
            cause?: Error
        ): YtDlpProcessError => new YtDlpProcessError(
            message,
            code,
            Buffer.from(stderr),
            cause ? { cause } : undefined
        );

        const detachAndDrainOutput = () => {
            child.stdout.unpipe();
            if (!child.stdout.destroyed && !child.stdout.readableEnded) child.stdout.resume();
        };

        const stop = (): Promise<void> => {
            if (stopRequested) return closed;
            stopRequested = true;
            detachAndDrainOutput();
            if (processClosed) return closed;

            if (!hasExited()) {
                try { child.kill('SIGTERM'); } catch { /* Escalate and supervise below. */ }
            }

            forceKillTimer = setTimeout(() => {
                forceKillTimer = undefined;
                if (!hasExited()) {
                    try { child.kill('SIGKILL'); } catch { /* Supervisor handles a stuck child. */ }
                }
                if (!processClosed) {
                    stuckTimer = setTimeout(() => { if (!processClosed) this.onStuckProcess(); }, this.forceKillTimeoutMs);
                    stuckTimer.unref();
                }
            }, this.forceKillTimeoutMs);
            forceKillTimer.unref();
            return closed;
        };

        const failAndStop = (error: YtDlpProcessError) => {
            settle({
                status: 'failed',
                exitCode: child.exitCode,
                signal: child.signalCode,
                error
            });
            void stop();
        };

        child.stderr.on('data', (value: Buffer | string) => {
            const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
            stderr = appendTail(stderr, chunk, this.maxStderrBytes);
        });
        child.stdout.once('error', error => {
            failAndStop(createFailure(
                `yt-dlp stdout failed: ${error.message}`,
                'STDOUT_FAILURE',
                error
            ));
        });
        child.stderr.once('error', error => {
            failAndStop(createFailure(
                `yt-dlp stderr failed: ${error.message}`,
                'STDERR_FAILURE',
                error
            ));
        });
        child.once('error', error => {
            failAndStop(createFailure(
                `Failed to start yt-dlp: ${error.message}`,
                'SPAWN_FAILURE',
                error
            ));
        });
        child.once('close', (exitCode, signal) => {
            processClosed = true;
            clearForceKillTimer();
            if (stuckTimer) clearTimeout(stuckTimer);
            this.activeStops.delete(stop);
            this.activeProcesses--;
            if (purpose === 'background') this.backgroundProcesses--;
            resolveClosed();

            if (outcomeSettled) return;
            const exit: YtDlpProcessExit = {
                exitCode,
                signal,
                stderr: Buffer.from(stderr)
            };

            if (stopRequested) {
                settle({ status: 'stopped', ...exit });
                return;
            }
            if (exitCode === 0) {
                settle({ status: 'succeeded', ...exit });
                return;
            }

            const outcome = exitCode === null
                ? `yt-dlp closed after signal ${signal ?? 'unknown'}`
                : `yt-dlp closed with code ${exitCode}`;
            const error = createFailure(outcome, 'PROCESS_FAILURE');
            Object.assign(error, { exitCode, signal });
            settle({ status: 'failed', exitCode, signal, error });
        });

        this.activeStops.add(stop);
        return { stdout: child.stdout, completion, stop };
    }

    public async shutdown(): Promise<void> {
        this.shuttingDown = true;
        await Promise.all([...this.activeStops].map(stop => stop()));
    }
}

export const ytDlpProcessManager = new YtDlpProcessManager();
