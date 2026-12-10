export interface CoinEmojiIds {
    heads?: string;
    tails?: string;
}

/** Invalid or absent cosmetic IDs disable the corresponding thumbnail. */
export function readCoinEmojiIds(env: NodeJS.ProcessEnv): CoinEmojiIds {
    const valid = (value: string | undefined) => value && /^[1-9]\d{0,19}$/.test(value) ? value : undefined;
    return { heads: valid(env.GOON_COIN_HEADS), tails: valid(env.GOON_COIN_TAILS) };
}
