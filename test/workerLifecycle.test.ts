import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { WorkerLifecycle } from '../src/workerLifecycle.js';

// The child runs the same lifecycle module without relying on a prebuilt dist/.
const moduleUrl = pathToFileURL(path.resolve('src/workerLifecycle.ts')).href;
const processManagerUrl = pathToFileURL(path.resolve('src/audio/YtDlpProcessManager.ts')).href;

function runWorker(body: string, signalWhenReady = false): Promise<{ code: number | null; output: string }> {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--experimental-transform-types', '--input-type=module', '-e', `import { WorkerLifecycle } from ${JSON.stringify(moduleUrl)};\n${body}`], { stdio: ['ignore', 'pipe', 'pipe'] });
        let output = '';
        let signalled = false;
        child.stdout.on('data', chunk => {
            output += chunk;
            if (signalWhenReady && !signalled && output.includes('worker ready for SIGTERM')) {
                signalled = true;
                child.kill('SIGTERM');
            }
        });
        child.stderr.on('data', chunk => { output += chunk; });
        child.once('error', reject);
        const timeout = setTimeout(() => { child.kill(); reject(new Error('worker did not exit')); }, 3000);
        child.once('close', code => { clearTimeout(timeout); resolve({ code, output }); });
    });
}

describe('worker lifecycle', () => {
    it('tracks readiness and does not restore it after shutdown begins', async () => {
        const exit = vi.fn();
        const lifecycle = new WorkerLifecycle(() => {}, 100, exit);
        expect(lifecycle.ready).toBe(false);
        lifecycle.markReady();
        expect(lifecycle.ready).toBe(true);
        lifecycle.markUnready();
        expect(lifecycle.ready).toBe(false);
        const shutdown = lifecycle.shutdown();
        lifecycle.markReady();
        expect(lifecycle.ready).toBe(false);
        await shutdown;
        expect(exit).toHaveBeenCalledExactlyOnceWith(0);
    });

    it.each([
        "process.on('uncaughtException', () => lifecycle.fatal()); setTimeout(() => { throw new Error('fatal'); }, 0);",
        "process.on('unhandledRejection', () => lifecycle.fatal()); Promise.reject(new Error('fatal'));"
    ])('exits nonzero on a fatal process error', async body => {
        const result = await runWorker(`const lifecycle = new WorkerLifecycle(() => {}); ${body} setInterval(() => {}, 1000);`);
        expect(result.code).toBe(1);
    });

    it('cleans up before exiting after a termination event', async () => {
        const result = await runWorker(`
            const lifecycle = new WorkerLifecycle(async () => { console.log('sessions and media closed'); });
            process.on('SIGTERM', () => void lifecycle.shutdown());
            process.emit('SIGTERM');
        `);
        expect(result.code).toBe(0);
        expect(result.output).toContain('sessions and media closed');
    });

    it('waits for a real media child to close on termination', async () => {
        const result = await runWorker(`
            const { YtDlpProcessManager } = await import(${JSON.stringify(processManagerUrl)});
            const processes = new YtDlpProcessManager({ command: process.execPath });
            const child = processes.stream(['-e', "process.stdout.write('ready'); setInterval(() => {}, 1000)"]);
            child.stdout.once('data', () => {
                const lifecycle = new WorkerLifecycle(async () => {
                    await processes.shutdown();
                    const outcome = await child.completion;
                    if (outcome.status !== 'stopped') throw new Error('media child did not stop');
                    console.log('media child closed');
                });
                process.on('SIGTERM', () => void lifecycle.shutdown());
                if (process.platform === 'win32') process.emit('SIGTERM');
                else console.log('worker ready for SIGTERM');
            });
        `, process.platform !== 'win32');
        expect(result.code).toBe(0);
        expect(result.output).toContain('media child closed');
    });

    it('exits nonzero within the deadline if cleanup never finishes', async () => {
        const result = await runWorker(`
            const lifecycle = new WorkerLifecycle(() => new Promise(() => {}), 40);
            process.on('SIGTERM', () => void lifecycle.shutdown());
            process.emit('SIGTERM');
        `);
        expect(result.code).toBe(1);
    });

    it('does not treat a handled promise rejection as fatal', async () => {
        const result = await runWorker(`
            const lifecycle = new WorkerLifecycle(() => {});
            process.on('unhandledRejection', () => lifecycle.fatal());
            await Promise.reject(new Error('handled')).catch(() => {});
            await lifecycle.shutdown();
        `);
        expect(result.code).toBe(0);
    });
});
