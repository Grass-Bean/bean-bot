// Stub only the Discord transport; audio resources still use the real voice library.
export * from '@discordjs/voice';
export const joinVoiceChannel = () => globalThis.smokeVoice.connection;
export const createAudioPlayer = () => globalThis.smokeVoice.player;
export const entersState = async target => target;
