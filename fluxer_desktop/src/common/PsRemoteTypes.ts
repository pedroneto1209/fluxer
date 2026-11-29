// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Types for the PlayStation Remote Play bridge (main/PsRemote.ts <-> renderer).
// The renderer keeps a copy of these in fluxer_app/src/types/electron.d.ts.

export interface PsRemoteDiscoveredHost {
	address: string;
	ps5: boolean;
	target: number;
	/** "ready" or "standby" (rest mode). */
	state: string;
	name: string;
	hostId: string;
	runningApp: string;
}

export interface PsRemoteLinkedConsole {
	name: string;
	address: string;
	hostId: string;
	linkedAt: string;
}

export interface PsRemoteState {
	/** The helper exe is bundled (Windows build). */
	available: boolean;
	console: PsRemoteLinkedConsole | null;
	logPath: string;
}

export interface PsRemoteRegisterOptions {
	host: PsRemoteDiscoveredHost;
	accountId: string;
	pin: string;
}

export type PsRemoteResult<T = object> = ({ok: true} & T) | {ok: false; code: string; message: string};

export interface PsRemoteStartOptions {
	resolution: 720 | 1080;
	fps: 30 | 60;
	/** kbps; omitted = console default for the preset. */
	bitrate?: number;
}

export interface PsRemoteEventMessage {
	sessionId: string;
	event: {event: string; [key: string]: unknown};
}

export interface PsRemoteVideoMessage {
	sessionId: string;
	framesLost: number;
	recovered: boolean;
	data: ArrayBuffer;
}

export interface PsRemoteAudioHeaderMessage {
	sessionId: string;
	channels: number;
	bits: number;
	rate: number;
	frameSize: number;
}

export interface PsRemoteAudioMessage {
	sessionId: string;
	data: ArrayBuffer;
}

export interface PsRemoteEndMessage {
	sessionId: string;
	exitCode: number | null;
	reason: string;
}

export interface PsRemoteApi {
	getState: () => Promise<PsRemoteState>;
	discover: () => Promise<PsRemoteResult<{hosts: Array<PsRemoteDiscoveredHost>}>>;
	psnLogin: () => Promise<PsRemoteResult<{accountId: string}>>;
	register: (options: PsRemoteRegisterOptions) => Promise<PsRemoteResult<{console: PsRemoteLinkedConsole}>>;
	forget: () => Promise<void>;
	start: (options: PsRemoteStartOptions) => Promise<PsRemoteResult<{sessionId: string}>>;
	stop: (sessionId: string) => Promise<void>;
	requestKeyframe: (sessionId: string) => Promise<void>;
	log: (line: string) => Promise<void>;
	readLog: () => Promise<string>;
	/** Raw H.264 of the last stream's first seconds ([u32 LE length][access unit]...), or null. */
	readVideoSample: () => Promise<ArrayBuffer | null>;
	showLogFile: () => Promise<void>;
	onEvent: (callback: (message: PsRemoteEventMessage) => void) => () => void;
	onVideo: (callback: (message: PsRemoteVideoMessage) => void) => () => void;
	onAudioHeader: (callback: (message: PsRemoteAudioHeaderMessage) => void) => () => void;
	onAudio: (callback: (message: PsRemoteAudioMessage) => void) => () => void;
	onEnd: (callback: (message: PsRemoteEndMessage) => void) => () => void;
}
