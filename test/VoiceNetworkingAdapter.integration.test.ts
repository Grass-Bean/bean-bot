import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Networking, NetworkingStatusCode, VoiceConnection, VoiceConnectionDisconnectReason, VoiceConnectionStatus } from '@discordjs/voice';
import { VoiceNetworkingAdapter } from '../src/audio/VoiceNetworkingAdapter.js';

function createConnection() {
    let gateway!: any;
    const transport = { sendPayload: vi.fn().mockReturnValue(true), destroy: vi.fn() };
    const connection = new VoiceConnection(
        { guildId: '1', channelId: '2', group: 'default', selfDeaf: true, selfMute: false },
        { adapterCreator: methods => { gateway = methods; return transport; }, daveEncryption: false }
    );
    connection.on('error', () => {});
    return { connection, gateway, transport };
}

function connectGateway(gateway: any) {
    gateway.onVoiceStateUpdate({ guild_id: '1', channel_id: '2', session_id: 'session', user_id: '3' });
    gateway.onVoiceServerUpdate({ guild_id: '1', endpoint: 'voice.invalid', token: 'token' });
}

describe('voice networking adapter with the real voice library', () => {
    afterEach(() => vi.restoreAllMocks());

    function stubSocket() {
        // Keep VoiceConnection and Networking real while preventing any network I/O.
        return vi.spyOn(Networking.prototype as any, 'createWebSocket').mockImplementation(() =>
            Object.assign(new EventEmitter(), { destroy: vi.fn() })
        );
    }

    it('replaces and selectively destroys real connecting attempts', () => {
        const sockets = stubSocket();
        const { connection, gateway } = createConnection();
        const adapter = new VoiceNetworkingAdapter();
        try {
            connectGateway(gateway);
            expect(connection.state.status).toBe(VoiceConnectionStatus.Connecting);
            const first = adapter.connectingAttempt(connection) as Networking;
            const second = adapter.reconnect(connection) as Networking;
            expect(second).not.toBe(first);
            expect(first.state.code).toBe(NetworkingStatusCode.Closed);
            expect(sockets).toHaveBeenCalledTimes(2);
            adapter.destroyConnectingAttempt(connection, first);
            expect(second.state.code).not.toBe(NetworkingStatusCode.Closed);
            adapter.destroyConnectingAttempt(connection, second);
            expect(second.state.code).toBe(NetworkingStatusCode.Closed);
        } finally {
            if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy(false);
        }
    });

    it('ignores close events from a replaced networking instance', () => {
        stubSocket();
        const { connection, gateway } = createConnection();
        const adapter = new VoiceNetworkingAdapter();
        try {
            connectGateway(gateway);
            const old = adapter.connectingAttempt(connection) as Networking;
            const onClose = vi.fn();
            adapter.observeClose(connection, connection.state, onClose);
            adapter.reconnect(connection);
            old.emit('close', 4021);
            expect(onClose).not.toHaveBeenCalled();
            expect(connection.state.status).toBe(VoiceConnectionStatus.Connecting);
        } finally {
            if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy(false);
        }
    });

    it('reports recovery failure when the gateway has not supplied an endpoint', () => {
        const { connection } = createConnection();
        try {
            expect(() => new VoiceNetworkingAdapter().reconnect(connection)).toThrow('No voice server endpoint');
        } finally {
            connection.destroy(false);
        }
    });

    it('observes external 4014 disconnect before the library transitions state', () => {
        stubSocket();
        const { connection, gateway } = createConnection();
        const adapter = new VoiceNetworkingAdapter();
        try {
            connectGateway(gateway);
            const seen: unknown[] = [];
            adapter.observeClose(connection, connection.state, code => seen.push([code, connection.state.status]));
            const network = adapter.connectingAttempt(connection) as Networking;
            network.emit('close', 4014);
            expect(seen).toEqual([[4014, VoiceConnectionStatus.Connecting]]);
            expect(connection.state).toMatchObject({ status: VoiceConnectionStatus.Disconnected, reason: VoiceConnectionDisconnectReason.WebSocketClose, closeCode: 4014 });
        } finally {
            if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy(false);
        }
    });

    it('allows terminal close handling to stop the library rejoin path', () => {
        stubSocket();
        const { connection, gateway, transport } = createConnection();
        const adapter = new VoiceNetworkingAdapter();
        connectGateway(gateway);
        adapter.observeClose(connection, connection.state, () => connection.destroy(false));
        const network = adapter.connectingAttempt(connection) as Networking;
        network.emit('close', 4021);
        expect(connection.state.status).toBe(VoiceConnectionStatus.Destroyed);
        expect(transport.sendPayload).not.toHaveBeenCalled();
    });
});
