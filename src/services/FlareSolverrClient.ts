import axios from 'axios';
import 'dotenv/config';

export class ScraperBusyError extends Error {
    public constructor() { super('The scraper is busy.'); this.name = 'ScraperBusyError'; }
}

export class ScraperTimeoutError extends Error {
    public constructor() { super('The scraper request timed out.'); this.name = 'ScraperTimeoutError'; }
}

export const MAX_SCRAPER_RESPONSE_BYTES = 2 * 1024 * 1024;

export class FlareSolverrClient {
    private active = 0;

    public constructor(
        private readonly endpoint = process.env.FLARESOLVERR_URL || 'http://flaresolverr:8191/v1',
        private readonly timeoutMs = 15_000,
        private readonly maxConcurrent = 2,
        private readonly maxBytes = MAX_SCRAPER_RESPONSE_BYTES
    ) {}

    public async fetchRandom(): Promise<unknown> {
        if (this.active >= this.maxConcurrent) throw new ScraperBusyError();
        this.active++;
        const controller = new AbortController();
        const request = Promise.resolve().then(() => axios.post(this.endpoint, {
            cmd: 'request.get',
            url: 'https://nhentai.net/random/',
            maxTimeout: Math.max(1, this.timeoutMs - 2_000)
        }, {
            signal: controller.signal,
            timeout: this.timeoutMs,
            maxContentLength: this.maxBytes,
            maxRedirects: 0,
            proxy: false
        }));
        // The slot remains occupied if an adapter ignores abort and never settles.
        void request.then(() => { this.active--; }, () => { this.active--; });
        let timer: NodeJS.Timeout | undefined;
        const deadline = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
                controller.abort();
                reject(new ScraperTimeoutError());
            }, this.timeoutMs);
            timer.unref();
        });
        try {
            return (await Promise.race([request, deadline])).data;
        } finally {
            if (timer) clearTimeout(timer);
        }
    }
}

export const flareSolverrClient = new FlareSolverrClient();
