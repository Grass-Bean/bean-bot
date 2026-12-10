export type CommandScope = { mode: 'global' } | { mode: 'guild'; guildId: string };

export function parseCommandScope(env: NodeJS.ProcessEnv): CommandScope {
    if (env.GUILD_ONLY === 'false') return { mode: 'global' };
    if (env.GUILD_ONLY !== 'true') {
        throw new Error('GUILD_ONLY must be exactly true or false');
    }
    if (!env.GUILD_ID || !/^[1-9]\d{0,19}$/.test(env.GUILD_ID)) {
        throw new Error('GUILD_ID must be a numeric Discord ID when GUILD_ONLY=true');
    }
    return { mode: 'guild', guildId: env.GUILD_ID };
}
