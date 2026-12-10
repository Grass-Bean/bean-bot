import { VoiceConnectionStatus, type VoiceConnection, type VoiceConnectionState } from '@discordjs/voice';

/** Isolates the voice-library networking lifecycle relied on by recovery. */
export class VoiceNetworkingAdapter {
    private readonly observed = new WeakSet<object>();

    public observeClose(connection: VoiceConnection, state: VoiceConnectionState, onClose: (code: number) => void): void {
        if (state.status !== VoiceConnectionStatus.Connecting && state.status !== VoiceConnectionStatus.Ready) return;
        const networking = state.networking;
        if (this.observed.has(networking)) return;
        this.observed.add(networking);
        // Run ahead of the library's listener so terminal codes can close the session first.
        networking.prependOnceListener('close', code => {
            const current = connection.state;
            if (!('networking' in current) || current.networking !== networking) return;
            onClose(code);
        });
    }

    public reconnect(connection: VoiceConnection): object {
        connection.configureNetworking();
        const attempt = this.connectingAttempt(connection);
        if (!attempt) throw new Error('No voice server endpoint is available for recovery.');
        return attempt;
    }

    public connectingAttempt(connection: VoiceConnection): object | undefined {
        const state = connection.state;
        return state.status === VoiceConnectionStatus.Connecting ? state.networking : undefined;
    }

    public destroyConnectingAttempt(connection: VoiceConnection, expected: object | undefined, allowReplacement = false): void {
        const state = connection.state;
        if (state.status === VoiceConnectionStatus.Connecting && (allowReplacement || state.networking === expected)) {
            state.networking.destroy();
        }
    }
}
