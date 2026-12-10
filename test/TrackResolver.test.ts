import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TrackResolver, TrackResolverError, type YtDlpMetadata } from '../src/audio/TrackResolver.js';
import { YtDlpProcessError, type YtDlpProcessClient } from '../src/audio/YtDlpProcessManager.js';
import type { TrackMetadata } from '../src/audio/types.js';

const metadata = (overrides: Partial<YtDlpMetadata> = {}): YtDlpMetadata => ({
    title: 'A Song',
    webpage_url: 'https://www.youtube.com/watch?v=abc',
    duration: 42,
    thumbnail: 'https://img.youtube.com/cover.jpg',
    ...overrides
});

const collected = (value: unknown) => ({
    stdout: Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)),
    stderr: Buffer.alloc(0)
});

const createProcesses = () => ({
    collect: vi.fn(),
    stream: vi.fn()
}) as unknown as YtDlpProcessClient;

const expectResolverError = async (
    promise: Promise<unknown>,
    code: TrackResolverError['code']
) => {
    await expect(promise).rejects.toMatchObject({
        name: code === 'CANCELLED' ? 'AbortError' : 'TrackResolverError',
        code
    });
};

describe('TrackResolver', () => {
    let processes: YtDlpProcessClient;

    beforeEach(() => {
        processes = createProcesses();
    });

    it('validates resolver-owned options', () => {
        expect(() => new TrackResolver({ timeoutMs: 0 }, processes)).toThrow(RangeError);
        expect(() => new TrackResolver({ maxStdoutBytes: 16 * 1024 * 1024 + 1 }, processes))
            .toThrow(RangeError);
    });

    it.each([
        ['', 'INVALID_INPUT'],
        ['https://[invalid', 'INVALID_INPUT'],
        ['ftp://youtube.com/video', 'UNSUPPORTED_URL'],
        ['https://example.com/video', 'UNSUPPORTED_URL'],
        ['https://user:password@youtube.com/video', 'UNSUPPORTED_URL'],
        ['https://youtube.com:8443/video', 'UNSUPPORTED_URL']
    ] as const)('rejects invalid input %j before invoking yt-dlp', async (query, code) => {
        await expectResolverError(new TrackResolver({}, processes).resolve(query, 'user-a'), code);
        expect(processes.collect).not.toHaveBeenCalled();
    });

    it('builds metadata arguments and normalizes a successful response', async () => {
        vi.mocked(processes.collect).mockResolvedValue(collected(metadata({
            title: '  A\u0000 Song  '
        })));
        const resolver = new TrackResolver({}, processes);

        await expect(resolver.resolve('song name', 'user-a')).resolves.toMatchObject({
            kind: 'track',
            title: 'A  Song',
            url: 'https://www.youtube.com/watch?v=abc',
            duration: 42,
            thumbnail: 'https://img.youtube.com/cover.jpg',
            requestedBy: 'user-a'
        });
        expect(processes.collect).toHaveBeenCalledWith(
            [
                '--ignore-config', '--js-runtimes', `node:${process.execPath}`, '--no-playlist', '--quiet',
                '--print', '%(.{title,webpage_url,duration,thumbnail})j',
                '--', 'ytsearch1:song name'
            ],
            {
                signal: undefined,
                timeoutMs: 15_000,
                maxStdoutBytes: 1_000_000
            }
        );
    });

    it('accepts supported direct URLs, truncates titles, and drops unsafe thumbnails', async () => {
        vi.mocked(processes.collect).mockResolvedValue(collected(metadata({
            title: '🎵'.repeat(220),
            webpage_url: 'https://youtu.be/abc',
            duration: null,
            thumbnail: 'file:///secret'
        })));

        const result = await new TrackResolver({}, processes)
            .resolve('https://youtu.be/abc', 'user-b');

        expect(result.title.length).toBeLessThanOrEqual(200);
        expect(result.title).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
        expect(result.title.endsWith('…')).toBe(true);
        expect(result.duration).toBeUndefined();
        expect(result.thumbnail).toBeUndefined();
        expect(vi.mocked(processes.collect).mock.calls[0]![0]).toContain('https://youtu.be/abc');
    });

    it.each(['https://youtube.com:443/watch?v=abc', 'http://youtube.com:80/watch?v=abc'])(
        'accepts an explicit standard port', async query => {
            vi.mocked(processes.collect).mockResolvedValue(collected(metadata()));
            await expect(new TrackResolver({}, processes).resolve(query, 'user')).resolves.toMatchObject({ kind: 'track' });
        }
    );

    it('resolves autoplay from a YouTube mix and skips the seed track', async () => {
        vi.mocked(processes.collect).mockResolvedValue(collected(
            [
                metadata(),
                metadata({
                    title: 'Related Song',
                    webpage_url: 'https://www.youtube.com/watch?v=related',
                    thumbnail: null
                })
            ].map(item => JSON.stringify(item)).join('\n')
        ));
        const resolver = new TrackResolver({}, processes);
        const seed: TrackMetadata = {
            kind: 'track',
            id: 'seed',
            title: 'A Song',
            url: 'https://www.youtube.com/watch?v=abc',
            requestedBy: 'user-a'
        };

        await expect(resolver.resolveAutoplayCandidates(seed, 50)).resolves.toMatchObject([{
            kind: 'track',
            title: 'Related Song',
            url: 'https://www.youtube.com/watch?v=related',
            thumbnail: 'https://i.ytimg.com/vi/related/hqdefault.jpg',
            requestedBy: 'user-a',
            autoplay: true
        }]);
        expect(processes.collect).toHaveBeenCalledWith(
            [
                '--ignore-config', '--js-runtimes', `node:${process.execPath}`, '--flat-playlist', '--playlist-end', '50', '--quiet',
                '--print', '%(.{title,webpage_url,duration,thumbnail})j', '--',
                'https://www.youtube.com/watch?v=abc&list=RDabc'
            ],
            {
                signal: undefined,
                timeoutMs: 15_000,
                maxStdoutBytes: 1_000_000
            }
        );
    });

    it('returns a deduplicated autoplay candidate pool at the requested depth', async () => {
        vi.mocked(processes.collect).mockResolvedValue(collected(
            [
                metadata(),
                metadata({ title: 'Related', webpage_url: 'https://youtu.be/related' }),
                metadata({ title: 'Duplicate', webpage_url: 'https://youtube.com/watch?v=related' }),
                metadata({ title: 'Another', webpage_url: 'https://youtube.com/watch?v=another' })
            ].map(item => JSON.stringify(item)).join('\n')
        ));
        const seed: TrackMetadata = {
            kind: 'track',
            id: 'seed',
            title: 'A Song',
            url: 'https://www.youtube.com/watch?v=abc',
            requestedBy: 'user-a'
        };

        const candidates = await new TrackResolver({}, processes)
            .resolveAutoplayCandidates(seed, 50);

        expect(candidates.map(track => track.title)).toEqual(['Related', 'Another']);
        expect(vi.mocked(processes.collect).mock.calls[0]![0]).toContain('50');
    });

    it('returns no candidates when autoplay has no usable recommendation', async () => {
        vi.mocked(processes.collect).mockResolvedValue(collected(metadata()));
        const seed: TrackMetadata = {
            kind: 'track',
            id: 'seed',
            title: 'A Song',
            url: 'https://www.youtube.com/watch?v=abc',
            requestedBy: 'user-a'
        };

        await expect(new TrackResolver({}, processes).resolveAutoplayCandidates(seed, 50))
            .resolves.toEqual([]);
    });

    it('does not search for autoplay from non-YouTube media', async () => {
        const seed: TrackMetadata = {
            kind: 'track', id: 'clip', title: 'A Clip',
            url: 'https://instagram.com/reel/clip', requestedBy: 'user-a'
        };
        await expect(new TrackResolver({}, processes).resolveAutoplayCandidates(seed, 50))
            .resolves.toEqual([]);
        expect(processes.collect).not.toHaveBeenCalled();
    });

    it.each([
        ['not json', 'yt-dlp returned malformed metadata.'],
        [JSON.stringify({ title: '', webpage_url: 'https://youtube.com/a' }), 'yt-dlp returned incomplete track metadata.'],
        [JSON.stringify({ title: 'Song', webpage_url: 'https://evil.test/a' }), 'yt-dlp returned unsafe track metadata.'],
        [JSON.stringify({ title: 'Song', webpage_url: 'https://user:pass@youtube.com/a' }), 'yt-dlp returned unsafe track metadata.'],
        [JSON.stringify({ title: 'Song', webpage_url: 'https://youtube.com:8443/a' }), 'yt-dlp returned unsafe track metadata.']
    ])('rejects invalid successful output', async (output, message) => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        vi.mocked(processes.collect).mockResolvedValue(collected(output));

        await expect(new TrackResolver({}, processes).resolve('song', 'user'))
            .rejects.toMatchObject({ code: 'INVALID_RESPONSE', message });
    });

    it.each([
        ['CANCELLED', 'CANCELLED'],
        ['BUSY', 'BUSY'],
        ['TIMEOUT', 'TIMEOUT'],
        ['OUTPUT_LIMIT', 'OUTPUT_LIMIT']
    ] as const)('maps manager failure %s to resolver failure %s', async (sourceCode, targetCode) => {
        vi.mocked(processes.collect).mockRejectedValue(new YtDlpProcessError(
            'operation failed',
            sourceCode
        ));

        await expectResolverError(
            new TrackResolver({}, processes).resolve('song', 'user'),
            targetCode
        );
    });

    it('carries process diagnostics to the consuming boundary without logging twice', async () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        vi.mocked(processes.collect).mockRejectedValue(new YtDlpProcessError(
            'yt-dlp exited with code 2',
            'PROCESS_FAILURE',
            Buffer.from('failed https://youtube.com/watch?v=secret\n')
        ));

        await expectResolverError(
            new TrackResolver({ logDiagnostics: true }, processes).resolve('song', 'user'),
            'PROCESS_FAILURE'
        );
        expect(errorSpy).not.toHaveBeenCalled();
    });

    it('wraps manager startup failures', async () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const cause = Object.assign(new Error('missing command'), { code: 'ENOENT' });
        vi.mocked(processes.collect).mockRejectedValue(new YtDlpProcessError(
            'Failed to start yt-dlp: missing command',
            'SPAWN_FAILURE',
            Buffer.alloc(0),
            { cause }
        ));

        await expect(new TrackResolver({}, processes).resolve('song', 'user'))
            .rejects.toMatchObject({ code: 'PROCESS_FAILURE', cause: { code: 'SPAWN_FAILURE', cause } });
        expect(errorSpy).not.toHaveBeenCalled();
    });

    it('cancels before collection or passes the signal through', async () => {
        const alreadyAborted = new AbortController();
        alreadyAborted.abort();
        await expectResolverError(
            new TrackResolver({}, processes).resolve('song', 'user', alreadyAborted.signal),
            'CANCELLED'
        );
        expect(processes.collect).not.toHaveBeenCalled();

        const active = new AbortController();
        vi.mocked(processes.collect).mockResolvedValue(collected(metadata()));
        await new TrackResolver({}, processes).resolve('song', 'user', active.signal);
        expect(processes.collect).toHaveBeenCalledWith(
            expect.any(Array),
            expect.objectContaining({ signal: active.signal })
        );
    });
});
