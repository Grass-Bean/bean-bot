import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';

const executable = '/usr/local/bin/yt-dlp';
const selected = spawnSync('which', ['yt-dlp'], { encoding: 'utf8' });
assert.equal(selected.status, 0, 'yt-dlp is missing from PATH');
assert.equal(realpathSync(selected.stdout.trim()), realpathSync(executable), 'Unexpected yt-dlp executable');
const artifact = readFileSync(executable);
assert(artifact.subarray(0, 23).toString().startsWith('#!/usr/bin/env python3\n'), 'Expected the official Python zipapp');
assert.equal(createHash('sha256').update(artifact).digest('hex'), '72dc239eb5d7706361f166198753981d5353ef2d44672d0a5034a57ce595b26d');
const version = spawnSync(executable, ['--ignore-config', '--version'], { encoding: 'utf8' });
assert.equal(version.status, 0, 'yt-dlp or its Python interpreter failed to start');
assert.equal(version.stdout.trim(), '2026.12.06');

// Run only in a network-disabled container: the synthetic video cannot be fetched.
const probe = spawnSync(executable, [
    '--ignore-config', '--js-runtimes', `node:${process.execPath}`, '--verbose', '--simulate',
    '--socket-timeout', '1', '--retries', '0', '--extractor-retries', '0',
    'https://www.youtube.com/watch?v=abcdefghijk'
], { encoding: 'utf8', timeout: 10_000 });
assert(!probe.error, `Extractor probe failed to run: ${probe.error?.message}`);
assert.notEqual(probe.status, 0, 'The offline probe unexpectedly reached a provider');
const diagnostics = `${probe.stdout}\n${probe.stderr}`;
assert.match(diagnostics, /yt-dlp version stable@2026\.12\.06.*\(zip\)/);
assert.match(diagnostics, /Python 3\./);
assert.match(diagnostics, /yt_dlp_ejs-[\d.]+/);
assert.match(diagnostics, /JS runtimes:.*node-/);
assert.match(diagnostics, /JS Challenge Providers:.*\bnode(?! \(unavailable\))/);
console.log(`Verified ${selected.stdout.trim()} ${version.stdout.trim()}, bundled EJS and Node ${process.version}`);
