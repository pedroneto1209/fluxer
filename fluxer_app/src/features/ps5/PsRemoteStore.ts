// SPDX-License-Identifier: AGPL-3.0-or-later

// PS5 streaming from the user's own PC: link the console once, then share it in the call.
// The desktop app's Remote Play helper talks to the PS5; PsRemoteMedia decodes it; the
// result is published through the normal screen share path.
//
// Every step is written to ps-remote.log on the PC; when something fails the log is also
// uploaded to the server's diagnostics folder so the instance owner can read it.

import Config from '@app/features/app/config/Config';
import {isPsRemoteMediaSupported, PsRemoteMedia} from '@app/features/ps5/PsRemoteMedia';
import * as ToastCommands from '@app/features/ui/commands/ToastCommands';
import {getElectronAPI} from '@app/features/ui/utils/NativeUtils';
import MediaEngine from '@app/features/voice/engine/MediaEngineFacade';
import {sendVoiceDropReport} from '@app/features/voice/soundboard/SoundboardApi';
import {startConfiguredCustomTrackScreenShare} from '@app/features/voice/utils/ScreenShareStartFlow';
import type {
	PsRemoteApi,
	PsRemoteDiscoveredHost,
	PsRemoteEndMessage,
	PsRemoteEventMessage,
	PsRemoteLinkedConsole,
} from '@app/types/electron';
import {makeAutoObservable, runInAction, toJS} from 'mobx';

/** What the PS5 means when it refuses a session (RP-Application-Reason), in words a player can act on. */
const APP_REASON_MESSAGES: Record<string, string> = {
	'80108b12':
		'A Reprodução Remota está desligada no PS5. No PS5: Configurações → Sistema → Reprodução Remota → ative "Ativar Reprodução Remota" e tente de novo.',
	'80108b10': 'Outro aparelho já está usando o Remote Play deste PS5.',
	'80108b11': 'A versão do Remote Play do PS5 não é compatível. Atualize o PS5 e tente de novo.',
	'80108b15': 'O Remote Play do PS5 travou. Reinicie o PS5 e tente de novo.',
	'80108b09': 'O PS5 não reconhece mais este PC. Clique com o botão direito no botão do PS5 e vincule de novo.',
};

const FIRST_FRAME_TIMEOUT_MS = 30000;
const SHARE_WATCH_MS = 1000;
const LOG_UPLOAD_BYTES = 300 * 1024;
const SAMPLE_PART_BYTES = 340 * 1024;

export type PsRemotePhase = 'idle' | 'starting' | 'live' | 'stopping';
export type PsLinkStep = 'closed' | 'searching' | 'pick' | 'signIn' | 'pin' | 'linking' | 'done';

export function getPsRemoteApi(): PsRemoteApi | null {
	const api = getElectronAPI();
	return api?.platform === 'win32' ? (api.psRemote ?? null) : null;
}

class PsRemoteStore {
	/** The bundled helper exists and this PC can decode (Windows desktop app). */
	available = false;
	linkedConsole: PsRemoteLinkedConsole | null = null;
	phase: PsRemotePhase = 'idle';
	statusText = '';

	// Link dialog
	linkStep: PsLinkStep = 'closed';
	linkError: string | null = null;
	hosts: Array<PsRemoteDiscoveredHost> = [];
	selectedHost: PsRemoteDiscoveredHost | null = null;
	private accountId: string | null = null;

	private sessionId: string | null = null;
	private media: PsRemoteMedia | null = null;
	private watchTimer: ReturnType<typeof setInterval> | null = null;
	private unsubscribe: Array<() => void> = [];
	private sharePublished = false;
	/** Bumped by every start(), so a finished attempt's leftover awaits and timers can't touch a newer one. */
	private attempt = 0;

	constructor() {
		makeAutoObservable<
			this,
			'accountId' | 'sessionId' | 'media' | 'watchTimer' | 'unsubscribe' | 'sharePublished' | 'attempt'
		>(this, {
			accountId: false,
			sessionId: false,
			media: false,
			watchTimer: false,
			unsubscribe: false,
			sharePublished: false,
			attempt: false,
		});
	}

	private log(line: string): void {
		void getPsRemoteApi()?.log(line);
	}

	async refresh(): Promise<void> {
		const api = getPsRemoteApi();
		if (!api) return;
		try {
			const state = await api.getState();
			runInAction(() => {
				this.available = state.available && isPsRemoteMediaSupported();
				this.linkedConsole = state.console;
			});
		} catch {
			runInAction(() => {
				this.available = false;
			});
		}
	}

	// ------------------------------------------------------------ linking

	openLink(): void {
		this.linkStep = 'searching';
		this.linkError = null;
		this.hosts = [];
		this.selectedHost = null;
		void this.search();
	}

	closeLink(): void {
		this.linkStep = 'closed';
	}

	async search(): Promise<void> {
		const api = getPsRemoteApi();
		if (!api) return;
		runInAction(() => {
			this.linkStep = 'searching';
			this.linkError = null;
		});
		this.log('link: searching');
		const result = await api.discover();
		runInAction(() => {
			if (!result.ok) {
				this.linkError = result.message;
				this.hosts = [];
			} else {
				this.hosts = result.hosts.filter((h) => h.ps5);
				if (this.hosts.length === 0) {
					this.linkError =
						'Nenhum PS5 encontrado. Ligue o PS5 (ou deixe em modo de repouso) e confira se o PC está na mesma rede.';
				}
			}
			this.linkStep = 'pick';
		});
		if (!result.ok || this.hosts.length === 0) void this.uploadLog('link: no console found');
	}

	pickHost(host: PsRemoteDiscoveredHost): void {
		this.selectedHost = host;
		this.linkError = null;
		this.linkStep = this.accountId ? 'pin' : 'signIn';
	}

	async signIn(): Promise<void> {
		const api = getPsRemoteApi();
		if (!api) return;
		this.linkError = null;
		const result = await api.psnLogin();
		runInAction(() => {
			if (result.ok) {
				this.accountId = result.accountId;
				this.linkStep = 'pin';
			} else if (result.code !== 'psn_cancelled') {
				this.linkError = result.message;
			}
		});
		if (!result.ok && result.code !== 'psn_cancelled') void this.uploadLog(`link: psn login failed (${result.code})`);
	}

	async link(pin: string): Promise<void> {
		const api = getPsRemoteApi();
		if (!api || !this.selectedHost || !this.accountId) return;
		runInAction(() => {
			this.linkStep = 'linking';
			this.linkError = null;
		});
		// IPC can't clone MobX proxies: send a plain copy of the host.
		const host: PsRemoteDiscoveredHost = {...toJS(this.selectedHost)};
		this.log(`link: registering with ${host.name || 'PS5'} at ${host.address}`);
		let result: Awaited<ReturnType<typeof api.register>>;
		try {
			result = await api.register({host, accountId: this.accountId, pin});
		} catch (error) {
			this.log(`link: register call failed: ${String(error)}`);
			result = {ok: false, code: 'ipc', message: `Erro interno ao vincular: ${String(error)}`};
		}
		runInAction(() => {
			if (result.ok) {
				this.linkedConsole = result.console;
				this.linkStep = 'done';
			} else {
				this.linkError = result.message;
				this.linkStep = 'pin';
			}
		});
		if (!result.ok) void this.uploadLog(`link: register failed (${result.code})`);
	}

	async forget(): Promise<void> {
		await getPsRemoteApi()?.forget();
		runInAction(() => {
			this.linkedConsole = null;
		});
	}

	// ------------------------------------------------------------ streaming

	/** After an await: is this still the attempt in progress (not stopped, failed or replaced)? */
	private isCurrentStart(attempt: number): boolean {
		return this.attempt === attempt && this.phase === 'starting';
	}

	async start(): Promise<void> {
		const api = getPsRemoteApi();
		if (!api || this.phase !== 'idle') return;
		if (!this.linkedConsole) {
			this.openLink();
			return;
		}
		const attempt = ++this.attempt;
		runInAction(() => {
			this.phase = 'starting';
			this.statusText = 'Procurando o PS5…';
		});
		this.log(`start: room=${MediaEngine.room ? 'yes' : 'no'} build=${Config.PUBLIC_BUILD_VERSION}`);

		const result = await api.start({resolution: 1080, fps: 60});
		if (!result.ok) {
			if (this.isCurrentStart(attempt)) this.fail(result.message, `start failed (${result.code})`);
			return;
		}
		if (!this.isCurrentStart(attempt)) {
			// Cancelled while the console was being located.
			void api.stop(result.sessionId);
			return;
		}
		this.sessionId = result.sessionId;
		runInAction(() => {
			this.statusText = 'Conectando ao PS5…';
		});

		let firstFrame: () => void = () => {};
		const firstFramePromise = new Promise<void>((resolve) => {
			firstFrame = resolve;
		});
		try {
			this.media = new PsRemoteMedia(api, result.sessionId, {
				log: (line) => this.log(line),
				onFirstFrame: () => firstFrame(),
				onFatal: (reason) => {
					if (this.attempt === attempt) this.fail(reason, `media fatal: ${reason}`, {withSample: true});
				},
			});
		} catch (error) {
			this.fail('Este PC não consegue decodificar o vídeo do PS5.', `media init: ${String(error)}`);
			return;
		}
		this.unsubscribe.push(
			api.onEvent((message) => this.onHelperEvent(message)),
			api.onEnd((message) => this.onHelperEnd(message)),
		);

		let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
		const timedOut = await Promise.race([
			firstFramePromise.then(() => false),
			new Promise<boolean>((resolve) => {
				timeoutTimer = setTimeout(() => resolve(true), FIRST_FRAME_TIMEOUT_MS);
			}),
		]);
		clearTimeout(timeoutTimer);
		if (!this.isCurrentStart(attempt)) return;
		if (timedOut) {
			this.log(`no picture: ${this.media?.stats() ?? 'no media'}`);
			this.fail('O PS5 conectou, mas nenhuma imagem chegou.', 'no video frame within 30 s', {withSample: true});
			return;
		}

		runInAction(() => {
			this.statusText = 'Compartilhando…';
		});
		const media = this.media;
		if (!media) return;
		const started = await startConfiguredCustomTrackScreenShare({video: media.videoTrack, audio: media.audioTrack});
		if (!this.isCurrentStart(attempt)) return;
		if (!started) {
			this.fail('Não foi possível compartilhar o PS5 na call.', 'screen share publish failed');
			return;
		}
		this.sharePublished = true;
		runInAction(() => {
			this.phase = 'live';
			this.statusText = '';
		});
		this.log('live: shared in the call');
		this.watchShare();
	}

	/** Stops the helper when the share is ended from elsewhere (stop button, leaving the call). */
	private watchShare(): void {
		this.watchTimer = setInterval(() => {
			const participant = MediaEngine.room?.localParticipant;
			const ended = !participant?.isScreenShareEnabled || this.media?.videoTrack.readyState === 'ended';
			if (ended && this.phase === 'live') {
				this.log('share ended from the call, stopping the PS5 stream');
				this.sharePublished = false;
				void this.stop();
			}
		}, SHARE_WATCH_MS);
	}

	private onHelperEvent(message: PsRemoteEventMessage): void {
		if (message.sessionId !== this.sessionId) return;
		const {event} = message;
		if (event.event === 'connected' && this.phase === 'starting') {
			runInAction(() => {
				this.statusText = 'Esperando a imagem…';
			});
		} else if (event.event === 'error') {
			this.fail(String(event.message ?? 'Erro no PS5'), `helper error ${String(event.code)}`);
		} else if (event.event === 'quit' && this.phase !== 'stopping') {
			const reason = String(event.reason ?? '');
			const appReason = String(event.appReason ?? '').toLowerCase();
			const friendly =
				APP_REASON_MESSAGES[appReason] ??
				(/in use/i.test(reason)
					? APP_REASON_MESSAGES['80108b10']
					: `O PS5 encerrou a conexão (${reason}${appReason ? `, código ${appReason}` : ''}).`);
			this.fail(friendly, `helper quit: ${reason} app=${appReason || '-'} ${String(event.detail ?? '')}`);
		}
	}

	private onHelperEnd(message: PsRemoteEndMessage): void {
		if (message.sessionId !== this.sessionId) return;
		if (this.phase === 'stopping' || this.phase === 'idle') return;
		this.fail('A conexão com o PS5 caiu.', `helper exited ${message.exitCode}`);
	}

	async stop(): Promise<void> {
		if (this.phase === 'idle' || this.phase === 'stopping') return;
		const wasStarting = this.phase === 'starting';
		runInAction(() => {
			this.phase = 'stopping';
		});
		this.log(`stop (${wasStarting ? 'while starting' : 'live'}) ${this.media?.stats() ?? ''}`);
		await this.teardown();
	}

	private async teardown(): Promise<void> {
		if (this.watchTimer) clearInterval(this.watchTimer);
		this.watchTimer = null;
		for (const off of this.unsubscribe) off();
		this.unsubscribe = [];
		const api = getPsRemoteApi();
		if (this.sessionId) await api?.stop(this.sessionId);
		this.sessionId = null;
		if (this.sharePublished && MediaEngine.room?.localParticipant.isScreenShareEnabled) {
			try {
				await MediaEngine.setScreenShareEnabled(false);
			} catch {}
		}
		this.sharePublished = false;
		this.media?.close();
		this.media = null;
		runInAction(() => {
			this.phase = 'idle';
			this.statusText = '';
		});
	}

	private fail(userMessage: string, logLine: string, options: {withSample?: boolean} = {}): void {
		if (this.phase === 'idle' && !this.sessionId) {
			ToastCommands.error(`PS5: ${userMessage}`);
			void this.uploadLog(logLine);
			return;
		}
		if (this.phase === 'stopping') return;
		runInAction(() => {
			this.phase = 'stopping';
		});
		this.log(`fail: ${logLine}`);
		ToastCommands.error(`PS5: ${userMessage}`);
		void this.teardown().then(async () => {
			await this.uploadLog(logLine);
			if (options.withSample) await this.uploadVideoSample(logLine);
		});
	}

	/**
	 * Sends the first seconds of the PS5's raw video (saved by the desktop app) in a few reports,
	 * so the exact stream can be replayed by the developer. Only video: no audio, no keys.
	 */
	private async uploadVideoSample(reason: string): Promise<void> {
		const api = getPsRemoteApi();
		if (!api) return;
		try {
			const sample = await api.readVideoSample();
			if (!sample || sample.byteLength === 0) return;
			const bytes = new Uint8Array(sample);
			const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
			const parts = Math.ceil(bytes.byteLength / SAMPLE_PART_BYTES);
			for (let part = 0; part < parts; part++) {
				const chunk = bytes.subarray(part * SAMPLE_PART_BYTES, (part + 1) * SAMPLE_PART_BYTES);
				let binary = '';
				for (let i = 0; i < chunk.length; i += 0x8000) {
					binary += String.fromCharCode(...chunk.subarray(i, i + 0x8000));
				}
				await sendVoiceDropReport({
					kind: 'ps5-video-sample',
					reason,
					build: Config.PUBLIC_BUILD_VERSION,
					sampleId: id,
					part,
					parts,
					totalBytes: bytes.byteLength,
					data: btoa(binary),
				});
			}
			this.log(`video sample uploaded (${bytes.byteLength} bytes in ${parts} parts, id ${id})`);
		} catch (error) {
			this.log(`video sample upload failed: ${String(error)}`);
		}
	}

	/** Sends ps-remote.log to the server's diagnostics folder (same place as call-drop reports). */
	async uploadLog(reason: string): Promise<boolean> {
		const api = getPsRemoteApi();
		if (!api) return false;
		try {
			const log = await api.readLog();
			await sendVoiceDropReport({
				kind: 'ps5-remote',
				reason,
				build: Config.PUBLIC_BUILD_VERSION,
				userAgent: navigator.userAgent,
				log: log.length > LOG_UPLOAD_BYTES ? log.slice(log.length - LOG_UPLOAD_BYTES) : log,
			});
			this.log(`log uploaded (${reason})`);
			return true;
		} catch (error) {
			this.log(`log upload failed: ${String(error)}`);
			return false;
		}
	}
}

export default new PsRemoteStore();
