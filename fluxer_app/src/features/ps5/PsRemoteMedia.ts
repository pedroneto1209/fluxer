// SPDX-License-Identifier: AGPL-3.0-or-later

// Turns the PS5's H.264 (Annex-B) video and Opus audio, as forwarded by the desktop app's
// Remote Play helper, into MediaStreamTracks with WebCodecs. Those tracks are then shared in
// the call like any screen share.
//
// Decoded frames go to a MediaStreamTrackGenerator. Two fallbacks keep it working on PCs where
// something in that chain misbehaves, and the counters are logged so a failure explains itself:
// - the decoder accepts chunks but never outputs: reconfigure it in software, from a new keyframe;
// - the generator never accepts a frame: draw the frames to a canvas and share its stream instead.

import type {PsRemoteApi, PsRemoteAudioHeaderMessage, PsRemoteVideoMessage} from '@app/types/electron';

type GeneratorTrack<T> = MediaStreamTrack & {writable: WritableStream<T>};
type GeneratorCtor = new (options: {kind: 'video' | 'audio'}) => GeneratorTrack<VideoFrame | AudioData>;
type HardwarePreference = 'no-preference' | 'prefer-software';

const KEYFRAME_REQUEST_INTERVAL_MS = 1000;
/** Frames handed to the decoder without any output before trying the software decoder. */
const NO_OUTPUT_CHUNK_LIMIT = 90;
/** How long the generator may hold its first frame before switching to the canvas. */
const SINK_STALL_MS = 2000;
/** Frames written to the generator and not yet accepted; above this, new frames are skipped. */
const MAX_PENDING_WRITES = 3;
const TICK_MS = 500;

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

/** The SPS and PPS NAL units of an Annex-B buffer (with their start codes), or null when it has none. */
export function extractParameterSets(data: Uint8Array): Uint8Array | null {
	const units: Array<[number, number]> = [];
	let current: [number, number] | null = null;
	for (let i = 0; i + 3 < data.length; i++) {
		if (data[i] !== 0 || data[i + 1] !== 0) continue;
		let codeLength = 0;
		if (data[i + 2] === 1) codeLength = 3;
		else if (data[i + 2] === 0 && data[i + 3] === 1) codeLength = 4;
		if (!codeLength || i + codeLength >= data.length) continue;
		if (current) {
			current[1] = i;
			current = null;
		}
		const type = data[i + codeLength] & 0x1f;
		if (type === 7 || type === 8) {
			current = [i, data.length];
			units.push(current);
		}
		i += codeLength;
	}
	if (units.length === 0) return null;
	const size = units.reduce((sum, [start, end]) => sum + end - start, 0);
	const out = new Uint8Array(size);
	let offset = 0;
	for (const [start, end] of units) {
		out.set(data.subarray(start, end), offset);
		offset += end - start;
	}
	return out;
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

/** Where decoded video frames go: a track the call can publish. */
interface VideoSink {
	readonly kind: 'generator' | 'canvas';
	readonly track: MediaStreamTrack;
	/** Takes ownership of the frame. */
	push(frame: VideoFrame): void;
	/** Frames this sink has delivered into its track. */
	delivered(): number;
	pending(): number;
	close(): void;
}

function createGeneratorSink(Generator: GeneratorCtor, onError: (error: unknown) => void): VideoSink {
	const track = new Generator({kind: 'video'}) as GeneratorTrack<VideoFrame>;
	try {
		track.contentHint = 'motion';
	} catch {}
	const writer = track.writable.getWriter();
	let pending = 0;
	let delivered = 0;
	let closed = false;
	return {
		kind: 'generator',
		track,
		push(frame) {
			if (closed) {
				frame.close();
				return;
			}
			pending++;
			writer.write(frame).then(
				() => {
					pending--;
					delivered++;
				},
				(error) => {
					pending--;
					frame.close();
					onError(error);
				},
			);
		},
		delivered: () => delivered,
		pending: () => pending,
		close() {
			closed = true;
			writer.close().catch(() => {});
			track.stop();
		},
	};
}

function createCanvasSink(): VideoSink {
	const canvas = document.createElement('canvas');
	canvas.width = 1920;
	canvas.height = 1080;
	const context = canvas.getContext('2d', {alpha: false});
	const track = canvas.captureStream(60).getVideoTracks()[0];
	try {
		track.contentHint = 'motion';
	} catch {}
	let delivered = 0;
	let closed = false;
	// Only the newest frame is drawn, outside the decoder's output callback: if drawing is slow,
	// frames are skipped here instead of backing up the decoder.
	let latest: VideoFrame | null = null;
	let drawScheduled = false;
	const draw = () => {
		drawScheduled = false;
		const frame = latest;
		latest = null;
		if (!frame) return;
		try {
			if (closed || !context) return;
			if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
				canvas.width = frame.displayWidth;
				canvas.height = frame.displayHeight;
			}
			context.drawImage(frame, 0, 0);
			delivered++;
		} finally {
			frame.close();
		}
	};
	const channel = new MessageChannel();
	channel.port1.onmessage = draw;
	return {
		kind: 'canvas',
		track,
		push(frame) {
			if (closed) {
				frame.close();
				return;
			}
			latest?.close();
			latest = frame;
			if (!drawScheduled) {
				drawScheduled = true;
				channel.port2.postMessage(null);
			}
		},
		delivered: () => delivered,
		pending: () => 0,
		close() {
			closed = true;
			latest?.close();
			latest = null;
			channel.port1.close();
			track.stop();
		},
	};
}

export class PsRemoteMedia {
	readonly audioTrack: MediaStreamTrack;

	private sink: VideoSink;
	private readonly audioWriter: WritableStreamDefaultWriter<AudioData>;
	private videoDecoder: VideoDecoder | null = null;
	private audioDecoder: AudioDecoder | null = null;
	private codec: string | null = null;
	private hardware: HardwarePreference = 'no-preference';
	private parameterSets: Uint8Array | null = null;
	private waitingForKey = true;
	private lastKeyRequest = 0;
	private firstFrameReported = false;
	private firstOutputAt = 0;
	private readonly startedAt = performance.now();
	private audioTimestampUs = 0;
	private audioFrameUs = 10000;
	private closed = false;
	private readonly unsubscribe: Array<() => void> = [];
	private readonly tickTimer: ReturnType<typeof setInterval>;
	private lastStatsLog = 0;

	// Counters, all logged by stats().
	private received = 0;
	private keysReceived = 0;
	private decoded = 0;
	private outputs = 0;
	private decodedAtConfigure = 0;
	private outputsAtConfigure = 0;
	private decodeErrors = 0;
	private droppedQueue = 0;
	private droppedSink = 0;
	private waitingSkipped = 0;

	constructor(
		private readonly api: PsRemoteApi,
		private readonly sessionId: string,
		private readonly callbacks: PsRemoteMediaCallbacks,
	) {
		const Generator = getGeneratorCtor();
		if (!Generator) throw new Error('MediaStreamTrackGenerator is not available');
		this.sink = createGeneratorSink(Generator, (error) =>
			this.callbacks.log(`video sink write failed: ${String(error)}`),
		);
		const audio = new Generator({kind: 'audio'}) as GeneratorTrack<AudioData>;
		this.audioTrack = audio;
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
		this.tickTimer = setInterval(() => this.tick(), TICK_MS);
	}

	/** The video track to publish. Stable once onFirstFrame has fired. */
	get videoTrack(): MediaStreamTrack {
		return this.sink.track;
	}

	private requestKeyframe(): void {
		const now = performance.now();
		if (now - this.lastKeyRequest < KEYFRAME_REQUEST_INTERVAL_MS) return;
		this.lastKeyRequest = now;
		void this.api.requestKeyframe(this.sessionId);
	}

	private createVideoDecoder(codec: string): void {
		try {
			if (this.videoDecoder && this.videoDecoder.state !== 'closed') this.videoDecoder.close();
		} catch {}
		this.codec = codec;
		const decoder = new VideoDecoder({
			output: (frame) => this.onVideoFrame(frame),
			error: (error) => {
				this.decodeErrors++;
				this.callbacks.log(`video decoder error #${this.decodeErrors}: ${String(error)}`);
				if (this.closed || decoder !== this.videoDecoder) return;
				if (this.decodeErrors > 20) {
					this.callbacks.onFatal('O vídeo do PS5 não pôde ser decodificado.');
					return;
				}
				if (this.decodeErrors >= 3 && this.hardware !== 'prefer-software') {
					this.hardware = 'prefer-software';
					this.callbacks.log('switching the video decoder to software after repeated errors');
				}
				// Start over from the next keyframe.
				this.videoDecoder = null;
				this.waitingForKey = true;
				this.requestKeyframe();
			},
		});
		decoder.configure({codec, optimizeForLatency: true, hardwareAcceleration: this.hardware});
		this.videoDecoder = decoder;
		this.decodedAtConfigure = this.decoded;
		this.outputsAtConfigure = this.outputs;
		this.callbacks.log(`video decoder configured: ${codec} (${this.hardware})`);
	}

	private handleVideo(message: PsRemoteVideoMessage): void {
		if (this.closed) return;
		let data = new Uint8Array(message.data);
		const {types, sps} = scanAnnexB(data);
		const isKey = types.has(5);
		this.received++;
		if (isKey) this.keysReceived++;
		if (this.received <= 3 || (isKey && this.keysReceived <= 3)) {
			this.callbacks.log(
				`video frame #${this.received}: ${data.byteLength} bytes, NAL types [${[...types].sort((a, b) => a - b).join(',')}]`,
			);
		}
		if (sps) {
			this.parameterSets = extractParameterSets(data) ?? this.parameterSets;
			const codec = avcCodecString(sps);
			if (codec !== this.codec || !this.videoDecoder) this.createVideoDecoder(codec);
		} else if (isKey && !this.videoDecoder && this.codec && this.parameterSets) {
			// A keyframe without SPS/PPS after a reset: reuse the last ones.
			this.createVideoDecoder(this.codec);
		}
		if (!this.videoDecoder) {
			this.waitingSkipped++;
			this.requestKeyframe();
			return;
		}
		if (this.waitingForKey) {
			if (!isKey) {
				this.waitingSkipped++;
				this.requestKeyframe();
				return;
			}
			this.waitingForKey = false;
			if (!sps && this.parameterSets) {
				const merged = new Uint8Array(this.parameterSets.byteLength + data.byteLength);
				merged.set(this.parameterSets, 0);
				merged.set(data, this.parameterSets.byteLength);
				data = merged;
			}
		}
		if (this.videoDecoder.decodeQueueSize > 8) {
			// The PC can't keep up: drop until the next keyframe instead of building latency.
			this.droppedQueue++;
			this.waitingForKey = true;
			this.requestKeyframe();
			return;
		}
		try {
			this.videoDecoder.decode(
				new EncodedVideoChunk({type: isKey ? 'key' : 'delta', timestamp: Math.round(performance.now() * 1000), data}),
			);
			this.decoded++;
		} catch (error) {
			this.callbacks.log(`video decode threw: ${String(error)}`);
			this.waitingForKey = true;
			this.requestKeyframe();
		}
	}

	private onVideoFrame(frame: VideoFrame): void {
		if (this.closed) {
			frame.close();
			return;
		}
		this.outputs++;
		if (this.outputs === 1) {
			this.firstOutputAt = performance.now();
			this.callbacks.log(`first decoded frame ${frame.displayWidth}x${frame.displayHeight}`);
		}
		if (this.sink.pending() >= MAX_PENDING_WRITES) {
			this.droppedSink++;
			frame.close();
			return;
		}
		this.sink.push(frame);
		this.checkFirstFrame();
	}

	private checkFirstFrame(): void {
		if (this.firstFrameReported || this.sink.delivered() === 0) return;
		this.firstFrameReported = true;
		this.callbacks.log(
			`first frame in the ${this.sink.kind} track after ${Math.round(performance.now() - this.startedAt)} ms`,
		);
		this.callbacks.onFirstFrame();
	}

	private tick(): void {
		if (this.closed) return;
		const now = performance.now();
		this.checkFirstFrame();

		// Decoder takes chunks but never outputs anything: try the software decoder.
		const decodedSinceConfigure = this.decoded - this.decodedAtConfigure;
		if (
			this.videoDecoder &&
			this.outputs === this.outputsAtConfigure &&
			decodedSinceConfigure >= NO_OUTPUT_CHUNK_LIMIT
		) {
			if (this.hardware !== 'prefer-software') {
				this.callbacks.log(
					`no decoder output after ${decodedSinceConfigure} frames, switching to the software decoder`,
				);
				this.hardware = 'prefer-software';
				try {
					this.videoDecoder.close();
				} catch {}
				this.videoDecoder = null;
				this.waitingForKey = true;
				this.lastKeyRequest = 0;
				this.requestKeyframe();
			} else if (!this.firstFrameReported) {
				this.callbacks.log(`no decoder output in software either: ${this.stats()}`);
				this.callbacks.onFatal('O vídeo do PS5 não pôde ser decodificado neste PC.');
				return;
			}
		}

		// Frames decode but the generator never takes one: share a canvas instead.
		if (
			!this.firstFrameReported &&
			this.sink.kind === 'generator' &&
			this.outputs > 0 &&
			this.sink.delivered() === 0 &&
			now - this.firstOutputAt > SINK_STALL_MS
		) {
			this.callbacks.log(`generator track took no frame in ${SINK_STALL_MS} ms, switching to a canvas track`);
			this.sink.close();
			this.sink = createCanvasSink();
		}

		const interval = this.firstFrameReported ? 30000 : 5000;
		if (now - this.lastStatsLog >= interval) {
			this.lastStatsLog = now;
			this.callbacks.log(`video stats: ${this.stats()}`);
		}
	}

	private handleAudioHeader(header: PsRemoteAudioHeaderMessage): void {
		if (this.closed) return;
		try {
			if (this.audioDecoder && this.audioDecoder.state !== 'closed') this.audioDecoder.close();
		} catch {}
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
		return [
			`rx=${this.received}`,
			`keys=${this.keysReceived}`,
			`decoded=${this.decoded}`,
			`out=${this.outputs}`,
			`delivered=${this.sink.delivered()}`,
			`pending=${this.sink.pending()}`,
			`sink=${this.sink.kind}`,
			`queue=${this.videoDecoder?.decodeQueueSize ?? '-'}`,
			`decoder=${this.videoDecoder?.state ?? 'none'}/${this.hardware}`,
			`codec=${this.codec ?? 'none'}`,
			`waitSkip=${this.waitingSkipped}`,
			`dropQueue=${this.droppedQueue}`,
			`dropSink=${this.droppedSink}`,
			`errors=${this.decodeErrors}`,
		].join(' ');
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		clearInterval(this.tickTimer);
		for (const off of this.unsubscribe) off();
		for (const decoder of [this.videoDecoder, this.audioDecoder]) {
			try {
				if (decoder && decoder.state !== 'closed') decoder.close();
			} catch {}
		}
		this.sink.close();
		this.audioWriter.close().catch(() => {});
		this.audioTrack.stop();
	}
}
