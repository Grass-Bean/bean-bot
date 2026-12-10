import { createServer, type Server } from 'node:http';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FlareSolverrClient } from '../src/services/FlareSolverrClient.js';

describe('FlareSolverrClient HTTP limits', () => {
    let server: Server | undefined;
    afterEach(async () => {
        if (!server) return;
        server.closeAllConnections();
        await new Promise<void>(resolve => server!.close(() => resolve()));
        server = undefined;
    });

    it('limits decompressed responses and releases capacity after rejection', async () => {
        let calls = 0;
        server = createServer((_request, response) => {
            calls++;
            const payload = JSON.stringify({ solution: { response: 'x'.repeat(calls === 1 ? 8192 : 10) } });
            response.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' });
            response.end(gzipSync(payload));
        });
        await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('No test server port');
        const client = new FlareSolverrClient(`http://127.0.0.1:${address.port}/v1`, 1000, 1, 1024);
        await expect(client.fetchRandom()).rejects.toThrow(/maxContentLength/i);
        await expect(client.fetchRandom()).resolves.toMatchObject({ solution: { response: 'x'.repeat(10) } });
    });

    it('aborts a stalled HTTP request and permits a later request', async () => {
        let calls = 0;
        let closed = false;
        server = createServer((_request, response) => {
            calls++;
            if (calls === 1) {
                response.on('close', () => { closed = true; });
                return;
            }
            response.writeHead(200, { 'Content-Type': 'application/json' });
            response.end('{"ok":true}');
        });
        await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('No test server port');
        const client = new FlareSolverrClient(`http://127.0.0.1:${address.port}/v1`, 100, 1, 1024);
        await expect(client.fetchRandom()).rejects.toThrow();
        await vi.waitFor(() => expect(closed).toBe(true));
        await expect(client.fetchRandom()).resolves.toEqual({ ok: true });
    });
});
