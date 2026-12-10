// Check the executable prism-media actually selects and decode a tiny WAV.
const { spawnSync } = require('node:child_process');
const { realpathSync } = require('node:fs');
const prism = require(require.resolve('prism-media', { paths: [require.resolve('@discordjs/voice')] }));
const info = prism.FFmpeg.getInfo();
const resolved = spawnSync('which', [info.command], { encoding: 'utf8' });
if (resolved.status !== 0 || realpathSync(resolved.stdout.trim()) !== realpathSync('/usr/bin/ffmpeg')) {
    throw new Error(`Unexpected FFmpeg selected: ${info.command}`);
}
const version = spawnSync(info.command, ['-version'], { encoding: 'utf8' });
if (version.status !== 0 || !/^ffmpeg version 7\.1\.6(?:[-\s]|$)/.test(version.stdout)) {
    throw new Error(`Unexpected FFmpeg version: ${version.stdout.split('\n')[0]}`);
}
const pcm = Buffer.alloc(9600);
const wav = Buffer.alloc(44);
wav.write('RIFF', 0); wav.writeUInt32LE(36 + pcm.length, 4); wav.write('WAVEfmt ', 8);
wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(48000, 24); wav.writeUInt32LE(96000, 28); wav.writeUInt16LE(2, 32);
wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(pcm.length, 40);
const decoded = spawnSync(info.command, ['-v', 'error', '-i', 'pipe:0', '-f', 's16le', '-ar', '48000', '-ac', '2', 'pipe:1'], {
    input: Buffer.concat([wav, pcm]), maxBuffer: 1024 * 1024
});
if (decoded.status !== 0 || !decoded.stdout?.length) {
    throw new Error(`FFmpeg fixture decode failed: ${decoded.stderr?.toString() || decoded.error?.message}`);
}
console.log(`FFmpeg: ${resolved.stdout.trim()} (${version.stdout.split('\n')[0]}), decoded ${decoded.stdout.length} bytes`);
