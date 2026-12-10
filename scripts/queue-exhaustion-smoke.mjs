import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { registerHooks } from 'node:module';
import { PassThrough } from 'node:stream';

const adapter = new URL('./smoke-voice-adapter.mjs', import.meta.url).href;
registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier === '@discordjs/voice' && context.parentURL?.endsWith('/audio/GuildAudioSessionManager.js')) {
            return { url: adapter, shortCircuit: true };
        }
        return nextResolve(specifier, context);
    }
});

const { AudioPlayerStatus, VoiceConnectionStatus } = await import('@discordjs/voice');
const { AudioResourceManager } = await import('../dist/audio/AudioResourceManager.js');
const { GuildAudioSessionManager } = await import('../dist/audio/GuildAudioSessionManager.js');
const connection = Object.assign(new EventEmitter(), {
    state: { status: VoiceConnectionStatus.Ready, networking: new EventEmitter() }, joinConfig: { channelId: 'voice' },
    subscribe() {}, destroy() {}
});
const player = Object.assign(new EventEmitter(), {
    state: { status: AudioPlayerStatus.Idle },
    play(resource) {
        const previous = this.state;
        this.state = { status: AudioPlayerStatus.Playing, resource };
        this.emit('stateChange', previous, this.state);
        this.emit('submitted', resource);
    },
    stop() { return true; }
});
globalThis.smokeVoice = { connection, player };
const resources = new AudioResourceManager();
resources.createTrackResource = metadata => ({ metadata, playbackDuration: 0, playStream: new PassThrough() });
const sessions = new GuildAudioSessionManager({ resources });
const timeout = setTimeout(() => { console.error('Queue exhaustion smoke test timed out'); process.exit(1); }, 5000);
try {
    await sessions.connect('guild', 'voice', () => {});
    const first = once(player, 'submitted');
    sessions.enqueue('guild', { kind: 'track', id: 'synthetic', title: 'Synthetic', url: 'https://youtube.com/watch?v=synthetic', requestedBy: 'test' }, null);
    await first;
    const next = once(player, 'submitted');
    player.emit(AudioPlayerStatus.Idle);
    const [fallback] = await next;
    assert.equal(fallback.metadata.kind, 'elevator');
    await once(fallback.playStream, 'readable');
    const packet = fallback.playStream.read();
    assert(Buffer.isBuffer(packet) && packet.length > 0, 'Queue fallback did not encode audio');
    sessions.disconnect('guild');
    assert(resources.isReleased(fallback) && fallback.playStream.destroyed, 'Queue fallback was not released');
    console.log(`Queue exhaustion produced ${packet.length} encoded bytes and released fallback audio`);
} finally {
    clearTimeout(timeout);
    sessions.shutdown();
}
