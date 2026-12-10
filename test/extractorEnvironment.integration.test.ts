import { afterEach, describe, expect, it, vi } from 'vitest';
import { YtDlpProcessManager } from '../src/audio/YtDlpProcessManager.js';

describe('extractor environment', () => {
    afterEach(() => vi.unstubAllEnvs());

    it('passes a usable PATH without exposing the bot token or other unrelated variables', async () => {
        vi.stubEnv('DISCORD_TOKEN', 'synthetic-secret');
        vi.stubEnv('EXTRACTOR_UNRELATED_SECRET', 'another-secret');
        const manager = new YtDlpProcessManager({ command: process.execPath });
        const result = await manager.collect([
            '-e', "process.stdout.write(JSON.stringify({path: process.env.PATH, token: process.env.DISCORD_TOKEN, secret: process.env.EXTRACTOR_UNRELATED_SECRET}))"
        ], { timeoutMs: 5000, maxStdoutBytes: 16_384 });
        const environment = JSON.parse(result.stdout.toString());
        expect(environment.path).toBe(process.env.PATH);
        expect(environment).not.toHaveProperty('token');
        expect(environment).not.toHaveProperty('secret');
    });
});
