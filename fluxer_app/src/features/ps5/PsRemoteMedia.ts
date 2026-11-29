// SPDX-License-Identifier: AGPL-3.0-or-later

// Turns the PS5's H.264 (Annex-B) video and Opus audio, as forwarded by the desktop app's
// Remote Play helper, into MediaStreamTracks with WebCodecs + MediaStreamTrackGenerator.
// Those tracks are then shared in the call like any screen share.

import type {PsRemoteApi, PsRemoteAudioHeaderMessage, PsRemoteVideoMessage} from '@app/types/electron';

type GeneratorTrack<T> = MediaStreamTrack & {writable: WritableStream<T>};
type GeneratorCtor = new (options: {kind: 'video' | 'audio'}) => GeneratorTrack<VideoFrame | AudioData>;

const KEYFRAME_REQUEST_INTERVAL_MS = 1000;

function getGeneratorCtor(): GeneratorCtor | undefined {
	return (window as typeof window & {MediaStreamTrackGenerator?: GeneratorCtor}).MediaStreamTrackGenerator;
}

export function isPsRemoteMediaSupported(): boolean {
	return (
		typeof getGeneratorCtor() === 'function' &&
		typeof window.VideoDecoder === 'function' &&
		typeof window.AudioDecoder === 'function'
	);
}

/** NAL unit types found in an Annex-B buffer, with the first SPS payload. */
export function scanAnnexB(data: Uint8Array): {types: Set<number>; sps: Uint8Array | null} {
	const types = new Set<number>();
	let sps: Uint8Array | null = null;
	for (let i = 0; i + 3 < data.length; i++) {
		if (data[i] !== 0 || data[i + 1] !== 0) continue;
		let start = -1;
		if (data[i + 2] === 1) start = i + 3;
		else if (data[i + 2] === 0 && data[i + 3] === 1) start = i + 4;
		if (start < 0 || start >= data.length) continue;
		const type = data[start] & 0x1f;
		types.add(type);
		if (type === 7 && !sps && start + 3 < data.length) sps = data.subarray(start, start + 4);
		i = start;
	}
	return {types, sps};
}

/** WebCodecs codec string from an SPS (profile, constraints, level): e.g. avc1.640028. */
export function avcCodecString(sps: Uint8Array): string {
	const hex = (v: number) => v.toString(16).padStart(2, '0');
	return `avc1.${hex(sps[1])}${hex(sps[2])}${hex(sps[3])}`;
}

export interface PsRemoteMediaCallbacks {
	log: (line: string) => void;
	onFirstFrame: () => void;
	onFatal: (reason: string) => void;
}

export class PsRemoteMedia {
	readonly videoTrack: MediaStreamTrack;
	readonly audioTrack: MediaStreamTrack;

	private readonly videoWriter: WritableStreamDefaultWriter<VideoFrame>;
	private readonly audioWriter: WritableStreamDefaultWriter<AudioData>;
	private videoDecoder: VideoDecoder | null = null;
	private audioDecoder: AudioDecoder | null = null;
	private codec: string | null = null;
	private waitingForKey = true;
	private lastKeyRequest = 0;
	private gotFirstFrame = false;
	private decodeErrors = 0;
	private droppedFrames = 0;
	private audioTimestampUs = 0;
	private audioFrameUs = 10000;
	private closed = false;
	private readonly unsubscribe: Array<() => void> = [];

	constructor(
		private readonly api: PsRemoteApi,
		private readonly sessionId: string,
		private readonly callbacks: PsRemoteMediaCallbacks,
	) {
		const Generator = getGeneratorCtor();
		if (!Generator) throw new Error('MediaStreamTrackGenerator is not available');
		const video = new Generator({kind: 'video'}) as GeneratorTrack<VideoFrame>;
		const audio = new Generator({kind: 'audio'}) as GeneratorTrack<AudioData>;
		this.videoTrack = video;
		this.audioTrack = audio;
		try {
			(video as MediaStreamTrack).contentHint = 'motion';
		} catch {}
		this.videoWriter = video.writable.getWriter();
		this.audioWriter = audio.writable.getWriter();

		this.unsubscribe.push(
			api.onVideo((message) => {
				if (message.sessionId === this.sessionId) this.handleVideo(message);
			}),
			api.onAudioHeader((message) => {
				if (message.sessionId === this.sessionId) this.handleAudioHeader(message);
			}),
			api.onAudio((message) => {
				if (message.sessionId === this.sessionId) this.handleAudio(message.data);
			}),
		);
	}

	private requestKeyframe(): void {
		const now = performance.now();
		if (now - this.lastKeyRequest < KEYFRAME_REQUEST_INTERVAL_MS) return;
		this.lastKeyRequest = now;
		void this.api.requestKeyframe(this.sessionId);
	}

	private createVideoDecoder(codec: string): void {
		this.videoDecoder?.close();
		this.codec = codec;
		const decoder = new VideoDecoder({
			output: (frame) => this.onVideoFrame(frame),
			error: (error) => {
				this.decodeErrors++;
				this.callbacks.log(`video decoder error #${this.decodeErrors}: ${String(error)}`);
				if (this.closed) return;
				if (this.decodeErrors > 20) {
					this.callbacks.onFatal('O vídeo do PS5 não pôde ser decodificado.');
					return;
				}
				// Start over from the next keyframe.
				this.videoDecoder = null;
				this.codec = null;
				this.waitingForKey = true;
				this.requestKeyframe();
			},
		});
		decoder.configure({codec, optimizeForLatency: true, hardwareAcceleration: 'no-preference'});
		this.videoDecoder = decoder;
		this.callbacks.log(`video decoder configured: ${codec}`);
	}

	private handleVideo(message: PsRemoteVideoMessage): void {
		if (this.closed) return;
		const data = new Uint8Array(message.data);
		const {types, sps} = scanAnnexB(data);
		const isKey = types.has(5);
		if (sps) {
			const codec = avcCodecString(sps);
			if (codec !== this.codec || !this.videoDecoder) this.createVideoDecoder(codec);
		}
		if (!this.videoDecoder) {
			this.requestKeyframe();
			return;
		}
		if (this.waitingForKey) {
			if (!isKey) {
				this.requestKeyframe();
				return;
			}
			this.waitingForKey = false;
		}
		if (this.videoDecoder.decodeQueueSize > 8) {
			// The PC can't keep up: drop until the next keyframe instead of building latency.
			this.droppedFrames++;
			this.waitingForKey = true;
			this.requestKeyframe();
			return;
		}
		try {
			this.videoDecoder.decode(
				new EncodedVideoChunk({type: isKey ? 'key' : 'delta', timestamp: Math.round(performance.now() * 1000), data}),
			);
		} catch (error) {
			this.callbacks.log(`video decode threw: ${String(error)}`);
			this.waitingForKey = true;
			this.requestKeyframe();
		}
	}

	private onVideoFrame(frame: VideoFrame): void {
		if (this.closed || (this.videoWriter.desiredSize ?? 1) <= 0) {
			frame.close();
			return;
		}
		if (!this.gotFirstFrame) {
			this.gotFirstFrame = true;
			this.callbacks.log(`first video frame ${frame.displayWidth}x${frame.displayHeight}`);
			this.callbacks.onFirstFrame();
		}
		this.videoWriter.write(frame).catch(() => frame.close());
	}

	private handleAudioHeader(header: PsRemoteAudioHeaderMessage): void {
		if (this.closed) return;
		this.audioDecoder?.close();
		this.audioFrameUs = header.rate > 0 ? Math.round((header.frameSize / header.rate) * 1e6) : 10000;
		const decoder = new AudioDecoder({
			output: (data) => {
				if (this.closed) {
					data.close();
					return;
				}
				this.audioWriter.write(data).catch(() => data.close());
			},
			error: (error) => {
				this.callbacks.log(`audio decoder error: ${String(error)}`);
				this.audioDecoder = null;
			},
		});
		decoder.configure({codec: 'opus', sampleRate: header.rate || 48000, numberOfChannels: header.channels || 2});
		this.audioDecoder = decoder;
		this.callbacks.log(`audio decoder configured: opus ${header.rate} Hz ${header.channels} ch`);
	}

	private handleAudio(data: ArrayBuffer): void {
		if (this.closed || !this.audioDecoder || this.audioDecoder.state !== 'configured') return;
		this.audioTimestampUs += this.audioFrameUs;
		try {
			this.audioDecoder.decode(new EncodedAudioChunk({type: 'key', timestamp: this.audioTimestampUs, data}));
		} catch (error) {
			this.callbacks.log(`audio decode threw: ${String(error)}`);
		}
	}

	stats(): string {
		return `decodeErrors=${this.decodeErrors} dropped=${this.droppedFrames} codec=${this.codec ?? 'none'}`;
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		for (const off of this.unsubscribe) off();
		for (const decoder of [this.videoDecoder, this.audioDecoder]) {
			try {
				if (decoder && decoder.state !== 'closed') decoder.close();
			} catch {}
		}
		this.videoWriter.close().catch(() => {});
		this.audioWriter.close().catch(() => {});
		this.videoTrack.stop();
		this.audioTrack.stop();
	}
}
