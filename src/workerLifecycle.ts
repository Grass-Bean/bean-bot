/** Owns fatal exits and bounded, idempotent shutdown of a worker. */
export class WorkerLifecycle {
    private state: 'starting' | 'ready' | 'stopping' = 'starting';
    private shutdownPromise?: Promise<void>;

    public constructor(
        private readonly cleanup: () => Promise<void> | void,
        private readonly timeoutMs = 8_000,
        private readonly exit: (code: number) => void = code => process.exit(code)
    ) {}

    public get ready(): boolean { return this.state === 'ready'; }
    public get stopping(): boolean { return this.state === 'stopping'; }
    public markReady(): void { if (!this.stopping) this.state = 'ready'; }
    public markUnready(): void { if (!this.stopping) this.state = 'starting'; }

    public fatal(): void {
        this.state = 'stopping';
        this.exit(1);
    }

    public shutdown(): Promise<void> {
        if (this.shutdownPromise) return this.shutdownPromise;
        this.state = 'stopping';
        this.shutdownPromise = new Promise<void>(resolve => {
            let finished = false;
            const finish = (code: number) => {
                if (finished) return;
                finished = true;
                clearTimeout(timeout);
                this.exit(code);
                resolve();
            };
            const timeout = setTimeout(() => finish(1), this.timeoutMs);
            Promise.resolve().then(() => this.cleanup()).then(() => {
                finish(0);
            }, () => {
                finish(1);
            });
        });
        return this.shutdownPromise;
    }
}
