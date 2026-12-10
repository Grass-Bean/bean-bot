import assert from 'node:assert/strict';
import { once } from 'node:events';
import path from 'node:path';
import { loadCommands } from '../dist/commandLoader.js';
import { AudioResourceManager } from '../dist/audio/AudioResourceManager.js';

const commands = await loadCommands(path.resolve('dist/commands'));
const registered = commands.map(({ command }) => command.data.toJSON());
assert.deepEqual(registered.map(command => command.name).sort(), [
    'autoplay', 'connect', 'disconnect', 'flip', 'help', 'lewd', 'play', 'queue', 'skip', 'slots'
], 'Packaged command set does not match the release contract');
const lewd = registered.find(command => command.name === 'lewd');
assert(lewd?.nsfw && lewd.contexts?.includes(0), 'Missing guild-only age restriction');

const manager = new AudioResourceManager();
const resource = manager.createElevatorResource();
let timer;
try {
    await Promise.race([
        once(resource.playStream, 'readable'),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('No fallback audio packet')), 5000); })
    ]);
    const packet = resource.playStream.read();
    assert(Buffer.isBuffer(packet) && packet.length > 0, 'Fallback produced no encoded packet');
    console.log(`Offline packaged audio: ${packet.length} encoded bytes; ${registered.length} commands loaded`);
} finally {
    clearTimeout(timer);
    manager.release(resource);
}
assert(resource.playStream.destroyed, 'Fallback resource was not released');
