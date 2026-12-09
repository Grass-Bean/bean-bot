import type { AudioResource } from '@discordjs/voice';

export interface TrackMetadata {
    kind: 'track';
    id: string;
    title: string;
    url: string;
    duration?: number;
    thumbnail?: string;
    requestedBy: string;
    autoplay?: boolean;
}

export interface ElevatorMetadata {
    kind: 'elevator';
    id: 'elevator';
    title: string;
}

export type AudioMetadata = TrackMetadata | ElevatorMetadata;
export type BeanAudioResource = AudioResource<AudioMetadata>;
