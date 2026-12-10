import { defineConfig } from 'vitest/config';

export default defineConfig({
    test: {
        environment: 'node',
        clearMocks: true,
        restoreMocks: true,
        env: { LOG_FORMAT: 'json', LOG_LEVEL: 'info', GOON_COIN_HEADS: '123456789012345678', GOON_COIN_TAILS: '987654321098765432', FLARESOLVERR_URL: 'http://flaresolverr:8191/v1' },
        coverage: {
            provider: 'v8',
            reporter: ['text', 'json-summary', 'html'],
            reportsDirectory: 'coverage',
            include: ['src/**/*.ts'],
            exclude: [
                'src/index.ts',
                'src/deploy-commands.ts',
                'src/discord.d.ts',
                'src/audio/types.ts'
            ],
            thresholds: {
                lines: 80,
                functions: 80,
                statements: 80,
                branches: 80
            }
        }
    }
});
