import { once } from 'node:events';
import { describe, expect, it } from 'vitest';
import { AudioResourceManager } from '../src/audio/AudioResourceManager.js';

describe('silent queue fallback', () => {
    it('encodes audio without a media file and releases the stream', async () => {
        const manager = new AudioResourceManager();
        const resource = manager.createElevatorResource();
        try {
            await once(resource.playStream, 'readable');
            const packet = resource.playStream.read();
            expect(Buffer.isBuffer(packet)).toBe(true);
            expect(packet.length).toBeGreaterThan(0);
        } finally {
            manager.release(resource);
        }
        expect(resource.playStream.destroyed).toBe(true);
        expect(manager.isReleased(resource)).toBe(true);
    });
});
