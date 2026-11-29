// SPDX-License-Identifier: AGPL-3.0-or-later
//
// PlayStation Remote Play bridge. Runs the bundled fluxer-ps-remote.exe (chiaki-ng based,
// see native/ps-remote) to find, link and stream the user's PS5 on their home network, and
// forwards its H.264 video and Opus audio to the renderer, which shares them in the call.
//
// Everything this feature does is written to <logs>/ps-remote.log so a friend can send it
// when something goes wrong (the renderer also uploads it to the server on failures).

import {type ChildProcessWithoutNullStreams, spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {createChildLogger} from '@electron/common/Logger';
import type {
	PsRemoteDiscoveredHost,
	PsRemoteLinkedConsole,
	PsRemoteRegisterOptions,
	PsRemoteResult,
	PsRemoteStartOptions,
	PsRemoteState,
} from '@electron/common/PsRemoteTypes';
import {app, BrowserWindow, ipcMain, net, safeStorage, shell, type WebContents} from 'electron';

const logger = createChildLogger('PsRemote');

const HELPER_DIR = 'ps-remote';
const HELPER_EXE = 'fluxer-ps-remote.exe';
const LOG_FILE = 'ps-remote.log';
const LOG_MAX_BYTES = 2 * 1024 * 1024;
const CONSOLE_FILE = 'ps-remote-console.json';

const FRAME_EVENT = 1;
const FRAME_VIDEO = 2;
const FRAME_AUDIO_HEADER = 3;
const FRAME_AUDIO = 4;

// PSN sign-in used only to read the account id the PS5 needs for linking (same flow as
// chiaki-ng and the official Remote Play app). Tokens are thrown away right after.
const PSN_CLIENT_ID = 'ba495a24-818c-472b-b12d-ff231c1b5745';
const PSN_CLIENT_SECRET = 'mvaiZkRsAsI1IBkY';
const PSN_REDIRECT = 'https://remoteplay.dl.playstation.net/remoteplay/redirect';
const PSN_SCOPE =
	'psn:clientapp referenceDataService:countryConfig.read pushNotification:webSocket.desktop.connect sessionManager:remotePlaySession.system.update';
const PSN_TOKEN_URL = 'https://auth.api.sonyentertainmentnetwork.com/2.0/oauth/token';
const PSN_LOGIN_URL =
	'https://auth.api.sonyentertainmentnetwork.com/2.0/oauth/authorize?service_entity=urn:service-entity:psn' +
	`&response_type=code&client_id=${PSN_CLIENT_ID}&redirect_uri=${encodeURIComponent(PSN_REDIRECT)}` +
	`&scope=${encodeURIComponent(PSN_SCOPE)}&request_locale=pt_BR&ui=pr&service_logo=ps&layout_type=popup` +
	'&smcid=remoteplay&prompt=always&PlatformPrivacyWs1=minimal&';

interface StoredConsole extends PsRemoteLinkedConsole {
	target: number;
	registKey: string;
	rpKey: string;
}

interface StreamSession {
	id: string;
	child: ChildProcessWithoutNullStreams;
	sender: WebContents;
	stopping: boolean;
}

let handlersRegistered = false;
const sessions = new Map<string, StreamSession>();

// ------------------------------------------------------------------ log file

function logPath(): string {
	return path.join(app.getPath('logs'), LOG_FILE);
}

/** The first seconds of the last stream's raw H.264, as [u32 LE length][access unit]... (no audio, no keys). */
const SAMPLE_FILE = 'ps-remote-sample.bin';
const SAMPLE_MAX_BYTES = 2.5 * 1024 * 1024;

function samplePath(): string {
	return path.join(app.getPath('logs'), SAMPLE_FILE);
}

class VideoSampleRecorder {
	private readonly parts: Array<Buffer> = [];
	private size = 0;
	private saved = false;

	add(accessUnit: Buffer): void {
		if (this.saved) return;
		if (this.size + 4 + accessUnit.length > SAMPLE_MAX_BYTES) {
			this.save();
			return;
		}
		const header = Buffer.alloc(4);
		header.writeUInt32LE(accessUnit.length, 0);
		this.parts.push(header, Buffer.from(accessUnit));
		this.size += 4 + accessUnit.length;
	}

	save(): void {
		if (this.saved || this.size === 0) return;
		this.saved = true;
		try {
			fs.writeFileSync(samplePath(), Buffer.concat(this.parts));
			psLog(`video sample saved: ${this.size} bytes`);
		} catch (error) {
			psLog(`video sample save failed: ${String(error)}`);
		}
		this.parts.length = 0;
	}
}

export function psLog(line: string): void {
	try {
		const file = logPath();
		try {
			if (fs.statSync(file).size > LOG_MAX_BYTES) {
				fs.renameSync(file, `${file}.old`);
			}
		} catch {}
		const text = line.replace(/\s+$/, '');
		fs.appendFileSync(file, `${new Date().toISOString()} ${text}\n`);
	} catch (error) {
		logger.warn('Could not write ps-remote.log', error);
	}
}

function readLogTail(maxBytes: number): string {
	const parts: Array<string> = [];
	for (const file of [`${logPath()}.old`, logPath()]) {
		try {
			parts.push(fs.readFileSync(file, 'utf8'));
		} catch {}
	}
	const all = parts.join('');
	return all.length > maxBytes ? all.slice(all.length - maxBytes) : all;
}

// Never log the keys.
function redactArgs(args: Array<string>): string {
	const out: Array<string> = [];
	for (let i = 0; i < args.length; i++) {
		out.push(args[i]);
		if (['--regist-key', '--rp-key', '--account-id', '--pin'].includes(args[i]) && i + 1 < args.length) {
			out.push('<hidden>');
			i++;
		}
	}
	return out.join(' ');
}

// ------------------------------------------------------------------ helper process

function helperPath(): string | null {
	const candidates: Array<string> = [];
	if (process.env.FLUXER_PS_REMOTE_PATH) candidates.push(process.env.FLUXER_PS_REMOTE_PATH);
	candidates.push(path.join(process.resourcesPath, HELPER_DIR, HELPER_EXE));
	if (!app.isPackaged) {
		candidates.push(path.join(app.getAppPath(), 'build_resources', 'win', HELPER_DIR, HELPER_EXE));
	}
	for (const candidate of candidates) {
		if (fs.existsSync(candidate)) return candidate;
	}
	return null;
}

type FrameHandler = (type: number, payload: Buffer) => void;

/** Splits the helper's stdout into frames: u8 type, u32 LE length, payload. */
class FrameReader {
	private buffer: Buffer = Buffer.alloc(0);
	constructor(private readonly onFrame: FrameHandler) {}

	push(chunk: Buffer): void {
		this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
		while (this.buffer.length >= 5) {
			const length = this.buffer.readUInt32LE(1);
			if (this.buffer.length < 5 + length) break;
			const type = this.buffer[0];
			const payload = this.buffer.subarray(5, 5 + length);
			this.buffer = this.buffer.subarray(5 + length);
			this.onFrame(type, payload);
		}
	}
}

function spawnHelper(args: Array<string>): ChildProcessWithoutNullStreams | null {
	const exe = helperPath();
	if (!exe) {
		psLog('helper exe not found');
		return null;
	}
	psLog(`run: ${redactArgs(args)}`);
	const child = spawn(exe, args, {windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']});
	let stderrRest = '';
	child.stderr.setEncoding('utf8');
	child.stderr.on('data', (text: string) => {
		const lines = (stderrRest + text).split('\n');
		stderrRest = lines.pop() ?? '';
		for (const line of lines) if (line.trim()) psLog(`helper ${line}`);
	});
	child.on('error', (error) => psLog(`helper spawn error: ${String(error)}`));
	return child;
}

function parseEvent(payload: Buffer): {event: string; [key: string]: unknown} | null {
	try {
		const parsed = JSON.parse(payload.toString('utf8')) as {event?: unknown};
		return typeof parsed.event === 'string' ? (parsed as {event: string}) : null;
	} catch {
		return null;
	}
}

/** Runs a one-shot helper command and collects its JSON events. */
function runOnce(
	args: Array<string>,
	timeoutMs: number,
): Promise<{events: Array<{event: string; [key: string]: unknown}>; exitCode: number | null}> {
	return new Promise((resolve) => {
		const child = spawnHelper(args);
		if (!child) {
			resolve({
				events: [{event: 'error', code: 'missing_helper', message: 'PS5 support is not installed.'}],
				exitCode: null,
			});
			return;
		}
		const events: Array<{event: string; [key: string]: unknown}> = [];
		const reader = new FrameReader((type, payload) => {
			if (type !== FRAME_EVENT) return;
			const event = parseEvent(payload);
			if (event) {
				events.push(event);
				if (event.event !== 'host') psLog(`event ${JSON.stringify(redactEvent(event))}`);
			}
		});
		child.stdout.on('data', (chunk: Buffer) => reader.push(chunk));
		const timer = setTimeout(() => {
			psLog(`helper timed out after ${timeoutMs} ms`);
			child.kill();
		}, timeoutMs);
		child.on('close', (code) => {
			clearTimeout(timer);
			psLog(`helper exited ${code}`);
			resolve({events, exitCode: code});
		});
		child.stdin.end();
	});
}

function redactEvent(event: {event: string; [key: string]: unknown}): object {
	if (event.event !== 'registered') return event;
	const {registKey: _r, rpKey: _k, ...rest} = event;
	return rest;
}

function firstError(events: Array<{event: string; [key: string]: unknown}>): {code: string; message: string} | null {
	const error = events.find((e) => e.event === 'error');
	if (!error) return null;
	return {code: String(error.code ?? 'error'), message: String(error.message ?? 'Erro desconhecido')};
}

// ------------------------------------------------------------------ linked console storage

function consoleFile(): string {
	return path.join(app.getPath('userData'), CONSOLE_FILE);
}

function loadConsole(): StoredConsole | null {
	try {
		const raw = JSON.parse(fs.readFileSync(consoleFile(), 'utf8')) as {enc?: string; plain?: StoredConsole};
		if (raw.enc && safeStorage.isEncryptionAvailable()) {
			return JSON.parse(safeStorage.decryptString(Buffer.from(raw.enc, 'base64'))) as StoredConsole;
		}
		return raw.plain ?? null;
	} catch {
		return null;
	}
}

function saveConsole(value: StoredConsole): void {
	const body = safeStorage.isEncryptionAvailable()
		? {enc: safeStorage.encryptString(JSON.stringify(value)).toString('base64')}
		: {plain: value};
	fs.writeFileSync(consoleFile(), JSON.stringify(body), {mode: 0o600});
}

function publicConsole(value: StoredConsole | null): PsRemoteLinkedConsole | null {
	if (!value) return null;
	return {name: value.name, address: value.address, hostId: value.hostId, linkedAt: value.linkedAt};
}

// ------------------------------------------------------------------ operations

async function discover(host?: string): Promise<PsRemoteResult<{hosts: Array<PsRemoteDiscoveredHost>}>> {
	const args = ['discover', '--timeout', '3'];
	if (host) args.push('--host', host);
	const {events} = await runOnce(args, 15000);
	const error = firstError(events);
	if (error) return {ok: false, ...error};
	const hosts = events.filter((e) => e.event === 'host') as unknown as Array<PsRemoteDiscoveredHost>;
	psLog(
		`discover found ${hosts.length}: ${hosts.map((h) => `${h.name}@${h.address} ${h.state} ps5=${h.ps5}`).join(', ')}`,
	);
	return {ok: true, hosts};
}

/** Finds the linked console now (its IP may have changed) and wakes it from rest mode. */
async function locateConsole(stored: StoredConsole): Promise<PsRemoteResult<{address: string}>> {
	for (let attempt = 0; attempt < 12; attempt++) {
		let found = await discover();
		let host = found.ok ? found.hosts.find((h) => h.hostId === stored.hostId) : undefined;
		if (!host) {
			found = await discover(stored.address);
			host = found.ok ? found.hosts.find((h) => h.hostId === stored.hostId || h.address === stored.address) : undefined;
		}
		if (!host) {
			if (attempt === 0) continue;
			return {
				ok: false,
				code: 'not_found',
				message: 'O PS5 não foi encontrado na sua rede. Ele está ligado (ou em modo de repouso) e na mesma rede do PC?',
			};
		}
		if (host.address !== stored.address) {
			saveConsole({...stored, address: host.address});
			stored.address = host.address;
		}
		if (host.state === 'ready') return {ok: true, address: host.address};
		if (attempt === 0 || attempt === 1) {
			psLog('console is in rest mode, sending wakeup');
			await runOnce(['wakeup', '--host', host.address, '--regist-key', stored.registKey], 10000);
		}
		await new Promise((r) => setTimeout(r, 2500));
	}
	return {ok: false, code: 'standby', message: 'O PS5 não saiu do modo de repouso. Ligue-o e tente de novo.'};
}

function psnLogin(parent: BrowserWindow | null): Promise<PsRemoteResult<{accountId: string}>> {
	return new Promise((resolve) => {
		psLog('psn login: opening window');
		const win = new BrowserWindow({
			width: 480,
			height: 720,
			parent: parent ?? undefined,
			modal: false,
			title: 'Entrar na PlayStation Network',
			autoHideMenuBar: true,
			webPreferences: {partition: `ps-remote-psn-${randomUUID()}`, sandbox: true, contextIsolation: true},
		});
		let settled = false;
		const finish = (result: PsRemoteResult<{accountId: string}>) => {
			if (settled) return;
			settled = true;
			if (!win.isDestroyed()) win.close();
			psLog(result.ok ? 'psn login: got account id' : `psn login failed: ${result.code} ${result.message}`);
			resolve(result);
		};
		win.webContents.session.webRequest.onBeforeRequest(
			{urls: ['https://remoteplay.dl.playstation.net/*']},
			(details, callback) => {
				callback({cancel: true});
				const code = new URL(details.url).searchParams.get('code');
				if (!code) {
					finish({ok: false, code: 'psn_no_code', message: 'A PlayStation não devolveu o código de login.'});
					return;
				}
				exchangePsnCode(code).then(finish, (error: unknown) =>
					finish({ok: false, code: 'psn_token', message: `Falha ao ler a conta PSN: ${String(error)}`}),
				);
			},
		);
		win.on('closed', () => finish({ok: false, code: 'psn_cancelled', message: 'Login cancelado.'}));
		win.loadURL(PSN_LOGIN_URL).catch((error: unknown) => psLog(`psn login load error: ${String(error)}`));
	});
}

async function exchangePsnCode(code: string): Promise<PsRemoteResult<{accountId: string}>> {
	const auth = `Basic ${Buffer.from(`${PSN_CLIENT_ID}:${PSN_CLIENT_SECRET}`).toString('base64')}`;
	const body = new URLSearchParams({
		grant_type: 'authorization_code',
		code,
		scope: PSN_SCOPE,
		redirect_uri: PSN_REDIRECT,
	});
	const tokenResponse = await net.fetch(PSN_TOKEN_URL, {
		method: 'POST',
		headers: {Authorization: auth, 'Content-Type': 'application/x-www-form-urlencoded'},
		body: body.toString(),
	});
	if (!tokenResponse.ok) throw new Error(`token HTTP ${tokenResponse.status}`);
	const token = (await tokenResponse.json()) as {access_token?: string};
	if (!token.access_token) throw new Error('no access token');
	const infoResponse = await net.fetch(`${PSN_TOKEN_URL}/${token.access_token}`, {headers: {Authorization: auth}});
	if (!infoResponse.ok) throw new Error(`account HTTP ${infoResponse.status}`);
	const info = (await infoResponse.json()) as {user_id?: string};
	if (!info.user_id || !/^\d+$/.test(info.user_id)) throw new Error('no user id');
	const bytes = Buffer.alloc(8);
	bytes.writeBigUInt64LE(BigInt(info.user_id));
	return {ok: true, accountId: bytes.toString('base64')};
}

async function register(options: PsRemoteRegisterOptions): Promise<PsRemoteResult<{console: PsRemoteLinkedConsole}>> {
	const pin = options.pin.replace(/\D/g, '');
	if (pin.length !== 8) return {ok: false, code: 'pin', message: 'O código tem 8 números.'};
	const {events} = await runOnce(
		[
			'register',
			'--host',
			options.host.address,
			'--target',
			String(options.host.target || 1000100),
			'--account-id',
			options.accountId,
			'--pin',
			pin,
		],
		45000,
	);
	const registered = events.find((e) => e.event === 'registered');
	if (!registered) {
		return {ok: false, ...(firstError(events) ?? {code: 'regist_failed', message: 'O PS5 não aceitou o vínculo.'})};
	}
	const stored: StoredConsole = {
		name: options.host.name || String(registered.nickname ?? 'PS5'),
		address: options.host.address,
		hostId: options.host.hostId,
		linkedAt: new Date().toISOString(),
		target: Number(registered.target) || options.host.target || 1000100,
		registKey: String(registered.registKey),
		rpKey: String(registered.rpKey),
	};
	saveConsole(stored);
	psLog(`linked console ${stored.name} (${stored.hostId}) at ${stored.address}`);
	return {ok: true, console: publicConsole(stored)!};
}

async function startStream(
	sender: WebContents,
	options: PsRemoteStartOptions,
): Promise<PsRemoteResult<{sessionId: string}>> {
	const stored = loadConsole();
	if (!stored) return {ok: false, code: 'not_linked', message: 'Nenhum PS5 vinculado.'};
	for (const session of sessions.values()) stopSession(session);

	const located = await locateConsole(stored);
	if (!located.ok) return located;

	const args = [
		'stream',
		'--host',
		located.address,
		'--target',
		String(stored.target),
		'--regist-key',
		stored.registKey,
		'--rp-key',
		stored.rpKey,
		'--res',
		String(options.resolution),
		'--fps',
		String(options.fps),
	];
	if (options.bitrate) args.push('--bitrate', String(options.bitrate));
	const child = spawnHelper(args);
	if (!child) return {ok: false, code: 'missing_helper', message: 'O suporte ao PS5 não está instalado.'};

	const session: StreamSession = {id: randomUUID(), child, sender, stopping: false};
	sessions.set(session.id, session);
	let videoFrames = 0;
	let lostTotal = 0;
	const sample = new VideoSampleRecorder();
	const statsTimer = setInterval(() => {
		psLog(`stream stats: ${videoFrames} video frames in 30 s, ${lostTotal} lost so far`);
		videoFrames = 0;
	}, 30000);

	const send = (channel: string, message: object) => {
		if (!sender.isDestroyed()) sender.send(channel, message);
	};
	const reader = new FrameReader((type, payload) => {
		switch (type) {
			case FRAME_EVENT: {
				const event = parseEvent(payload);
				if (event) {
					psLog(`event ${JSON.stringify(event)}`);
					send('ps-remote:event', {sessionId: session.id, event});
				}
				break;
			}
			case FRAME_VIDEO: {
				if (payload.length < 5) return;
				const framesLost = payload.readUInt32LE(0);
				videoFrames++;
				lostTotal += framesLost;
				const data = payload.subarray(5);
				sample.add(data);
				send('ps-remote:video', {
					sessionId: session.id,
					framesLost,
					recovered: payload[4] === 1,
					data: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
				});
				break;
			}
			case FRAME_AUDIO_HEADER:
				if (payload.length < 10) return;
				psLog(`audio header: ${payload[0]} ch, ${payload.readUInt32LE(2)} Hz, frame ${payload.readUInt32LE(6)}`);
				send('ps-remote:audio-header', {
					sessionId: session.id,
					channels: payload[0],
					bits: payload[1],
					rate: payload.readUInt32LE(2),
					frameSize: payload.readUInt32LE(6),
				});
				break;
			case FRAME_AUDIO:
				send('ps-remote:audio', {
					sessionId: session.id,
					data: payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength),
				});
				break;
		}
	});
	child.stdout.on('data', (chunk: Buffer) => reader.push(chunk));
	child.on('close', (code) => {
		clearInterval(statsTimer);
		sample.save();
		sessions.delete(session.id);
		psLog(`stream ended, exit ${code}${session.stopping ? ' (stopped by user)' : ''}`);
		send('ps-remote:end', {sessionId: session.id, exitCode: code, reason: session.stopping ? 'stopped' : 'exited'});
	});
	sender.once('destroyed', () => stopSession(session));
	return {ok: true, sessionId: session.id};
}

function stopSession(session: StreamSession): void {
	if (session.stopping) return;
	session.stopping = true;
	try {
		session.child.stdin.write('stop\n');
		session.child.stdin.end();
	} catch {}
	const child = session.child;
	setTimeout(() => {
		if (child.exitCode === null) child.kill();
	}, 5000);
}

// ------------------------------------------------------------------ IPC

export function registerPsRemoteHandlers(): void {
	if (handlersRegistered) return;
	handlersRegistered = true;
	ipcMain.handle(
		'ps-remote:get-state',
		(): PsRemoteState => ({
			available: helperPath() !== null,
			console: publicConsole(loadConsole()),
			logPath: logPath(),
		}),
	);
	ipcMain.handle('ps-remote:discover', () => discover());
	ipcMain.handle('ps-remote:psn-login', (event) => psnLogin(BrowserWindow.fromWebContents(event.sender)));
	ipcMain.handle('ps-remote:register', (_event, options: PsRemoteRegisterOptions) => {
		if (!options || typeof options.accountId !== 'string' || typeof options.pin !== 'string' || !options.host) {
			return {ok: false, code: 'bad_request', message: 'bad request'};
		}
		return register(options);
	});
	ipcMain.handle('ps-remote:forget', () => {
		try {
			fs.rmSync(consoleFile(), {force: true});
		} catch {}
		psLog('console unlinked');
	});
	ipcMain.handle('ps-remote:start', (event, options: PsRemoteStartOptions) => startStream(event.sender, options));
	ipcMain.handle('ps-remote:stop', (event, sessionId: string) => {
		const session = sessions.get(sessionId);
		if (session && session.sender.id === event.sender.id) stopSession(session);
	});
	ipcMain.handle('ps-remote:idr', (_event, sessionId: string) => {
		const session = sessions.get(sessionId);
		if (session && !session.stopping) session.child.stdin.write('idr\n');
	});
	ipcMain.handle('ps-remote:log', (_event, line: unknown) => {
		if (typeof line === 'string') psLog(`app ${line.slice(0, 2000)}`);
	});
	ipcMain.handle('ps-remote:read-log', () => readLogTail(400 * 1024));
	ipcMain.handle('ps-remote:read-sample', () => {
		try {
			const data = fs.readFileSync(samplePath());
			return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
		} catch {
			return null;
		}
	});
	ipcMain.handle('ps-remote:show-log', () => {
		if (!fs.existsSync(logPath())) psLog('log file created');
		shell.showItemInFolder(logPath());
	});
}

export function cleanupPsRemote(): void {
	if (!handlersRegistered) return;
	for (const channel of [
		'get-state',
		'discover',
		'psn-login',
		'register',
		'forget',
		'start',
		'stop',
		'idr',
		'log',
		'read-log',
		'read-sample',
		'show-log',
	]) {
		ipcMain.removeHandler(`ps-remote:${channel}`);
	}
	handlersRegistered = false;
	for (const session of sessions.values()) stopSession(session);
}
