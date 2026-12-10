import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

// Use synthetic secrets in an isolated context; never read or modify the real .env.
const context = mkdtempSync(path.join(tmpdir(), 'bean-bot-context-'));
const tag = `bean-bot-context-check:${randomUUID()}`;
const marker = `synthetic-${randomUUID()}`;
try {
    cpSync('.dockerignore', path.join(context, '.dockerignore'));
    mkdirSync(path.join(context, 'src'));
    writeFileSync(path.join(context, '.env'), marker);
    writeFileSync(path.join(context, 'src', '.env'), marker);
    writeFileSync(path.join(context, 'src', 'allowed.ts'), 'export const included = true;\n');
    writeFileSync(path.join(context, 'Dockerfile'), `FROM node:24-trixie@sha256:7d914ef53d195fe50cf52f47cf5c3db456b81979a83ebee005f89c88ec2a63e6\nCOPY . /context\nRUN test -f /context/src/allowed.ts && test ! -e /context/.env && test ! -e /context/src/.env\n`);
    execFileSync('docker', ['build', '--quiet', '--tag', tag, context], { stdio: 'inherit' });
    const output = execFileSync('docker', ['run', '--rm', '--network', 'none', '--env', `CONTEXT_TEST_MARKER=${marker}`, tag,
        'node', '-e', 'process.stdout.write(process.env.CONTEXT_TEST_MARKER || "")'], { encoding: 'utf8' });
    assert.equal(output, marker, 'Runtime environment injection failed');
    console.log('Synthetic environment files excluded; runtime environment injection works');
} finally {
    try { execFileSync('docker', ['image', 'rm', tag], { stdio: 'ignore' }); } catch { /* Build may have failed. */ }
    rmSync(context, { recursive: true, force: true });
}
