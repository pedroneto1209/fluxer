// SPDX-License-Identifier: AGPL-3.0-only
//
// fluxer-ps-remote: a tiny PlayStation Remote Play client for the Fluxer desktop app.
// Built on chiaki-ng's library (https://github.com/streetpea/chiaki-ng, AGPL-3.0).
//
// It never decodes anything. It hands the console's H.264 video and Opus audio to the
// desktop app over stdout, and the app turns them into a screen share.
//
// Usage:
//   fluxer-ps-remote discover [--timeout <s>] [--host <ip>]
//   fluxer-ps-remote register --host <ip> --target <n> --account-id <base64> --pin <8 digits>
//   fluxer-ps-remote wakeup   --host <ip> --regist-key <hex>
//   fluxer-ps-remote stream   --host <ip> --target <n> --regist-key <hex> --rp-key <hex>
//                             [--res 360|540|720|1080] [--fps 30|60] [--bitrate <kbps>]
//
// stdout carries frames: u8 type, u32 little-endian payload length, payload.
//   1 = JSON event (UTF-8)
//   2 = video sample: u32 LE frames_lost, u8 frame_recovered, then H.264 Annex-B bytes
//   3 = audio header: u8 channels, u8 bits, u32 LE rate, u32 LE frame_size
//   4 = audio packet: one Opus packet
// stdin (stream mode) takes lines: "stop", "idr". EOF on stdin also stops.
// Logs go to stderr as text.

#include <chiaki/common.h>
#include <chiaki/log.h>
#include <chiaki/session.h>
#include <chiaki/regist.h>
#include <chiaki/discovery.h>
#include <chiaki/discoveryservice.h>
#include <chiaki/base64.h>
#include <chiaki/thread.h>
#include <chiaki/audioreceiver.h>

#include <stdarg.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#include <winsock2.h>
#include <ws2tcpip.h>
#include <iphlpapi.h>
#include <windows.h>
#include <fcntl.h>
#include <io.h>
#else
#include <arpa/inet.h>
#include <ifaddrs.h>
#include <net/if.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>
#endif

#define FRAME_EVENT 1
#define FRAME_VIDEO 2
#define FRAME_AUDIO_HEADER 3
#define FRAME_AUDIO 4

#define MAX_BROADCAST_ADDRS 16

static ChiakiLog g_log;
static ChiakiMutex g_out_mutex;
static bool g_out_broken = false;

// ---------------------------------------------------------------- output

static void put_u32(uint8_t *p, uint32_t v)
{
	p[0] = (uint8_t)(v & 0xff);
	p[1] = (uint8_t)((v >> 8) & 0xff);
	p[2] = (uint8_t)((v >> 16) & 0xff);
	p[3] = (uint8_t)((v >> 24) & 0xff);
}

// Writes one frame (header + up to two payload parts) atomically.
static void write_frame2(uint8_t type, const uint8_t *a, size_t a_size, const uint8_t *b, size_t b_size)
{
	uint8_t head[5];
	head[0] = type;
	put_u32(head + 1, (uint32_t)(a_size + b_size));
	chiaki_mutex_lock(&g_out_mutex);
	if(!g_out_broken)
	{
		if(fwrite(head, 1, sizeof(head), stdout) != sizeof(head)
			|| (a_size && fwrite(a, 1, a_size, stdout) != a_size)
			|| (b_size && fwrite(b, 1, b_size, stdout) != b_size)
			|| fflush(stdout) != 0)
			g_out_broken = true;
	}
	chiaki_mutex_unlock(&g_out_mutex);
}

static void write_frame(uint8_t type, const uint8_t *buf, size_t size)
{
	write_frame2(type, buf, size, NULL, 0);
}

// Appends a JSON-escaped string (with quotes) to out.
static void json_str(char *out, size_t out_size, const char *s)
{
	size_t n = strlen(out);
	if(n + 1 >= out_size)
		return;
	out[n++] = '"';
	for(; s && *s && n + 7 < out_size; s++)
	{
		unsigned char c = (unsigned char)*s;
		if(c == '"' || c == '\\')
		{
			out[n++] = '\\';
			out[n++] = (char)c;
		}
		else if(c < 0x20)
			n += (size_t)snprintf(out + n, out_size - n, "\\u%04x", c);
		else
			out[n++] = (char)c;
	}
	if(n + 1 < out_size)
		out[n++] = '"';
	out[n] = '\0';
}

static void json_append(char *out, size_t out_size, const char *fmt, ...)
{
	size_t n = strlen(out);
	if(n >= out_size)
		return;
	va_list args;
	va_start(args, fmt);
	vsnprintf(out + n, out_size - n, fmt, args);
	va_end(args);
}

static void emit_json(const char *json)
{
	write_frame(FRAME_EVENT, (const uint8_t *)json, strlen(json));
}

static void emit_error(const char *code, const char *message)
{
	char buf[1024] = "{\"event\":\"error\",\"code\":";
	json_str(buf, sizeof(buf), code);
	json_append(buf, sizeof(buf), ",\"message\":");
	json_str(buf, sizeof(buf), message);
	json_append(buf, sizeof(buf), "}");
	emit_json(buf);
}

// Last "Reported Application Reason" chiaki logged: the PS5's own reason for refusing a session
// (e.g. 0x80108b12 = Remote Play is off in the console settings). Sent with the quit event.
static volatile unsigned g_app_reason = 0;

static void log_cb(ChiakiLogLevel level, const char *msg, void *user)
{
	(void)user;
	const char *tag = strstr(msg, "Application Reason: ");
	unsigned reason = 0;
	if(tag && sscanf(tag + strlen("Application Reason: "), "%x", &reason) == 1)
		g_app_reason = reason;
	fprintf(stderr, "[%c] %s\n", chiaki_log_level_char(level), msg);
	fflush(stderr);
}

// ---------------------------------------------------------------- helpers

static void sleep_ms(unsigned ms)
{
#ifdef _WIN32
	Sleep(ms);
#else
	struct timespec ts = { (time_t)(ms / 1000), (long)(ms % 1000) * 1000000L };
	nanosleep(&ts, NULL);
#endif
}

static void hex_encode(const uint8_t *in, size_t n, char *out)
{
	static const char digits[] = "0123456789abcdef";
	for(size_t i = 0; i < n; i++)
	{
		out[i * 2] = digits[in[i] >> 4];
		out[i * 2 + 1] = digits[in[i] & 0xf];
	}
	out[n * 2] = '\0';
}

static int hex_nibble(char c)
{
	if(c >= '0' && c <= '9') return c - '0';
	if(c >= 'a' && c <= 'f') return c - 'a' + 10;
	if(c >= 'A' && c <= 'F') return c - 'A' + 10;
	return -1;
}

// Decodes exactly n bytes of hex.
static bool hex_decode(const char *in, uint8_t *out, size_t n)
{
	if(!in || strlen(in) != n * 2)
		return false;
	for(size_t i = 0; i < n; i++)
	{
		int hi = hex_nibble(in[i * 2]);
		int lo = hex_nibble(in[i * 2 + 1]);
		if(hi < 0 || lo < 0)
			return false;
		out[i] = (uint8_t)((hi << 4) | lo);
	}
	return true;
}

static const char *arg_value(int argc, char **argv, const char *name)
{
	for(int i = 0; i + 1 < argc; i++)
		if(strcmp(argv[i], name) == 0)
			return argv[i + 1];
	return NULL;
}

static ChiakiTarget parse_target(const char *s)
{
	if(!s)
		return CHIAKI_TARGET_PS5_1;
	return (ChiakiTarget)strtol(s, NULL, 10);
}

// ---------------------------------------------------------------- discover

typedef struct {
	ChiakiMutex mutex;
	char seen[32][64]; // host_id or address of hosts already reported
	size_t seen_count;
} DiscoverState;

static void discovery_hosts_cb(ChiakiDiscoveryHost *hosts, size_t hosts_count, void *user)
{
	DiscoverState *state = user;
	chiaki_mutex_lock(&state->mutex);
	for(size_t i = 0; i < hosts_count; i++)
	{
		ChiakiDiscoveryHost *h = &hosts[i];
		const char *key = h->host_id ? h->host_id : (h->host_addr ? h->host_addr : "");
		bool already = false;
		for(size_t j = 0; j < state->seen_count; j++)
			if(strcmp(state->seen[j], key) == 0)
				already = true;
		if(already)
			continue;
		if(state->seen_count < 32)
		{
			strncpy(state->seen[state->seen_count], key, sizeof(state->seen[0]) - 1);
			state->seen_count++;
		}

		char buf[2048] = "{\"event\":\"host\",\"address\":";
		json_str(buf, sizeof(buf), h->host_addr ? h->host_addr : "");
		json_append(buf, sizeof(buf), ",\"ps5\":%s", chiaki_discovery_host_is_ps5(h) ? "true" : "false");
		json_append(buf, sizeof(buf), ",\"target\":%d", (int)chiaki_discovery_host_system_version_target(h));
		json_append(buf, sizeof(buf), ",\"state\":");
		json_str(buf, sizeof(buf), chiaki_discovery_host_state_string(h->state));
		json_append(buf, sizeof(buf), ",\"name\":");
		json_str(buf, sizeof(buf), h->host_name ? h->host_name : "");
		json_append(buf, sizeof(buf), ",\"hostId\":");
		json_str(buf, sizeof(buf), h->host_id ? h->host_id : "");
		json_append(buf, sizeof(buf), ",\"hostType\":");
		json_str(buf, sizeof(buf), h->host_type ? h->host_type : "");
		json_append(buf, sizeof(buf), ",\"runningApp\":");
		json_str(buf, sizeof(buf), h->running_app_name ? h->running_app_name : "");
		json_append(buf, sizeof(buf), "}");
		emit_json(buf);
	}
	chiaki_mutex_unlock(&state->mutex);
}

// Collects the IPv4 broadcast address of every active Ethernet / Wi-Fi interface.
static size_t collect_broadcast_addrs(struct sockaddr_storage *out, size_t max)
{
	size_t count = 0;
#ifdef _WIN32
	ULONG size = 0;
	if(GetAdaptersInfo(NULL, &size) != ERROR_BUFFER_OVERFLOW)
		return 0;
	IP_ADAPTER_INFO *info = malloc(size);
	if(!info)
		return 0;
	if(GetAdaptersInfo(info, &size) == NO_ERROR)
	{
		for(IP_ADAPTER_INFO *a = info; a && count < max; a = a->Next)
		{
			if(a->Type != IF_TYPE_IEEE80211 && a->Type != MIB_IF_TYPE_ETHERNET)
				continue;
			for(IP_ADDR_STRING *s = &a->IpAddressList; s && count < max; s = s->Next)
			{
				struct in_addr ip, mask;
				if(!s->IpAddress.String[0] || strcmp(s->IpAddress.String, "0.0.0.0") == 0)
					continue;
				if(inet_pton(AF_INET, s->IpAddress.String, &ip) != 1 || inet_pton(AF_INET, s->IpMask.String, &mask) != 1)
					continue;
				struct sockaddr_in sin = { 0 };
				sin.sin_family = AF_INET;
				sin.sin_addr.s_addr = ip.s_addr | ~mask.s_addr;
				memset(&out[count], 0, sizeof(out[count]));
				memcpy(&out[count], &sin, sizeof(sin));
				count++;
			}
		}
	}
	free(info);
#else
	struct ifaddrs *ifs = NULL;
	if(getifaddrs(&ifs) != 0)
		return 0;
	for(struct ifaddrs *i = ifs; i && count < max; i = i->ifa_next)
	{
		if(!i->ifa_addr || i->ifa_addr->sa_family != AF_INET || !i->ifa_netmask)
			continue;
		if(!(i->ifa_flags & IFF_UP) || (i->ifa_flags & IFF_LOOPBACK))
			continue;
		struct sockaddr_in sin = { 0 };
		sin.sin_family = AF_INET;
		sin.sin_addr.s_addr = ((struct sockaddr_in *)i->ifa_addr)->sin_addr.s_addr
			| ~((struct sockaddr_in *)i->ifa_netmask)->sin_addr.s_addr;
		memset(&out[count], 0, sizeof(out[count]));
		memcpy(&out[count], &sin, sizeof(sin));
		count++;
	}
	freeifaddrs(ifs);
#endif
	return count;
}

static int cmd_discover(int argc, char **argv)
{
	const char *timeout_s = arg_value(argc, argv, "--timeout");
	const char *host = arg_value(argc, argv, "--host");
	unsigned timeout_ms = timeout_s ? (unsigned)(atof(timeout_s) * 1000) : 4000;

	DiscoverState state = { 0 };
	chiaki_mutex_init(&state.mutex, false);

	struct sockaddr_in send_in = { 0 };
	send_in.sin_family = AF_INET;
	send_in.sin_addr.s_addr = 0xffffffff;
	struct sockaddr_storage send_addr = { 0 };
	memcpy(&send_addr, &send_in, sizeof(send_in));

	struct sockaddr_storage bcast[MAX_BROADCAST_ADDRS];
	size_t bcast_count = host ? 0 : collect_broadcast_addrs(bcast, MAX_BROADCAST_ADDRS);

	ChiakiDiscoveryServiceOptions options = { 0 };
	options.ping_ms = 500;
	options.ping_initial_ms = 0;
	options.hosts_max = 16;
	options.host_drop_pings = 10;
	options.cb = discovery_hosts_cb;
	options.cb_user = &state;
	options.send_addr = &send_addr;
	options.send_addr_size = sizeof(send_in);
	options.send_host = (char *)host;
	options.broadcast_addrs = bcast_count ? bcast : NULL;
	options.broadcast_num = bcast_count;

	ChiakiDiscoveryService service;
	ChiakiErrorCode err = chiaki_discovery_service_init(&service, &options, &g_log);
	if(err != CHIAKI_ERR_SUCCESS)
	{
		emit_error("discovery_init", chiaki_error_string(err));
		return 1;
	}
	sleep_ms(timeout_ms);
	chiaki_discovery_service_fini(&service);
	emit_json("{\"event\":\"discover_done\"}");
	chiaki_mutex_fini(&state.mutex);
	return 0;
}

// ---------------------------------------------------------------- register

typedef struct {
	ChiakiMutex mutex;
	ChiakiCond cond;
	bool done;
	bool success;
	ChiakiRegisteredHost host;
} RegistState;

static void regist_cb(ChiakiRegistEvent *event, void *user)
{
	RegistState *state = user;
	chiaki_mutex_lock(&state->mutex);
	state->done = true;
	state->success = event->type == CHIAKI_REGIST_EVENT_TYPE_FINISHED_SUCCESS;
	if(state->success && event->registered_host)
		state->host = *event->registered_host;
	chiaki_mutex_unlock(&state->mutex);
	chiaki_cond_signal(&state->cond);
}

static bool regist_done_pred(void *user)
{
	return ((RegistState *)user)->done;
}

static int cmd_register(int argc, char **argv)
{
	const char *host = arg_value(argc, argv, "--host");
	const char *account_id = arg_value(argc, argv, "--account-id");
	const char *pin = arg_value(argc, argv, "--pin");
	if(!host || !account_id || !pin)
	{
		emit_error("usage", "register needs --host, --account-id and --pin");
		return 2;
	}

	ChiakiRegistInfo info = { 0 };
	info.host = host;
	info.target = parse_target(arg_value(argc, argv, "--target"));
	info.broadcast = false;
	info.pin = (uint32_t)strtoul(pin, NULL, 10);
	info.console_pin = 0;
	info.psn_online_id = NULL;
	info.holepunch_info = NULL;
	info.rudp = NULL;
	size_t account_size = sizeof(info.psn_account_id);
	if(chiaki_base64_decode(account_id, strlen(account_id), info.psn_account_id, &account_size) != CHIAKI_ERR_SUCCESS
		|| account_size != CHIAKI_PSN_ACCOUNT_ID_SIZE)
	{
		emit_error("account_id", "PSN account id must be 8 bytes in base64");
		return 2;
	}

	RegistState state = { 0 };
	chiaki_mutex_init(&state.mutex, false);
	chiaki_cond_init(&state.cond);

	ChiakiRegist regist;
	ChiakiErrorCode err = chiaki_regist_start(&regist, &g_log, &info, regist_cb, &state);
	if(err != CHIAKI_ERR_SUCCESS)
	{
		emit_error("regist_start", chiaki_error_string(err));
		return 1;
	}
	chiaki_mutex_lock(&state.mutex);
	chiaki_cond_timedwait_pred(&state.cond, &state.mutex, 30000, regist_done_pred, &state);
	bool done = state.done, success = state.success;
	chiaki_mutex_unlock(&state.mutex);
	chiaki_regist_stop(&regist);
	chiaki_regist_fini(&regist);

	if(!done)
	{
		emit_error("regist_timeout", "The console did not answer. Is the code still on screen?");
		return 1;
	}
	if(!success)
	{
		emit_error("regist_failed", "The console refused the link. Check the code and try again.");
		return 1;
	}

	ChiakiRegisteredHost *h = &state.host;
	char regist_key_hex[sizeof(h->rp_regist_key) * 2 + 1];
	char rp_key_hex[sizeof(h->rp_key) * 2 + 1];
	char mac_hex[sizeof(h->server_mac) * 2 + 1];
	hex_encode((const uint8_t *)h->rp_regist_key, sizeof(h->rp_regist_key), regist_key_hex);
	hex_encode(h->rp_key, sizeof(h->rp_key), rp_key_hex);
	hex_encode(h->server_mac, sizeof(h->server_mac), mac_hex);
	char nickname[sizeof(h->server_nickname) + 1] = { 0 };
	memcpy(nickname, h->server_nickname, sizeof(h->server_nickname));

	char buf[1024] = "{\"event\":\"registered\",\"target\":";
	json_append(buf, sizeof(buf), "%d,\"registKey\":\"%s\",\"rpKey\":\"%s\",\"rpKeyType\":%u,\"mac\":\"%s\",\"nickname\":",
		(int)h->target, regist_key_hex, rp_key_hex, (unsigned)h->rp_key_type, mac_hex);
	json_str(buf, sizeof(buf), nickname);
	json_append(buf, sizeof(buf), "}");
	emit_json(buf);

	chiaki_cond_fini(&state.cond);
	chiaki_mutex_fini(&state.mutex);
	return 0;
}

// ---------------------------------------------------------------- wakeup

// The wakeup credential is the regist key (an ASCII hex string, zero padded) read as a hex number.
static bool regist_key_credential(const uint8_t *regist_key, size_t size, uint64_t *out)
{
	char key[CHIAKI_SESSION_AUTH_SIZE + 1] = { 0 };
	size_t n = 0;
	while(n < size && n < CHIAKI_SESSION_AUTH_SIZE && regist_key[n])
	{
		key[n] = (char)regist_key[n];
		n++;
	}
	if(n == 0 || n > 8)
		return false;
	char *end = NULL;
	*out = strtoull(key, &end, 16);
	return end && *end == '\0';
}

static int cmd_wakeup(int argc, char **argv)
{
	const char *host = arg_value(argc, argv, "--host");
	uint8_t regist_key[CHIAKI_SESSION_AUTH_SIZE];
	if(!host || !hex_decode(arg_value(argc, argv, "--regist-key"), regist_key, sizeof(regist_key)))
	{
		emit_error("usage", "wakeup needs --host and --regist-key");
		return 2;
	}
	uint64_t credential;
	if(!regist_key_credential(regist_key, sizeof(regist_key), &credential))
	{
		emit_error("regist_key", "invalid regist key");
		return 2;
	}
	ChiakiErrorCode err = chiaki_discovery_wakeup(&g_log, NULL, host, credential, true);
	if(err != CHIAKI_ERR_SUCCESS)
	{
		emit_error("wakeup", chiaki_error_string(err));
		return 1;
	}
	emit_json("{\"event\":\"wakeup_sent\"}");
	return 0;
}

// ---------------------------------------------------------------- stream

static ChiakiSession g_session;
static volatile bool g_session_quit = false;

static bool video_sample_cb(uint8_t *buf, size_t buf_size, int32_t frames_lost, bool frame_recovered, void *user)
{
	(void)user;
	uint8_t head[5];
	put_u32(head, (uint32_t)(frames_lost < 0 ? 0 : frames_lost));
	head[4] = frame_recovered ? 1 : 0;
	write_frame2(FRAME_VIDEO, head, sizeof(head), buf, buf_size);
	return true;
}

static void audio_header_cb(ChiakiAudioHeader *header, void *user)
{
	(void)user;
	uint8_t buf[10];
	buf[0] = header->channels;
	buf[1] = header->bits;
	put_u32(buf + 2, header->rate);
	put_u32(buf + 6, header->frame_size);
	write_frame(FRAME_AUDIO_HEADER, buf, sizeof(buf));
}

static void audio_frame_cb(uint8_t *buf, size_t buf_size, void *user)
{
	(void)user;
	write_frame(FRAME_AUDIO, buf, buf_size);
}

static void event_cb(ChiakiEvent *event, void *user)
{
	(void)user;
	switch(event->type)
	{
		case CHIAKI_EVENT_CONNECTED:
			emit_json("{\"event\":\"connected\"}");
			break;
		case CHIAKI_EVENT_LOGIN_PIN_REQUEST:
			// The console asks for its own "login passcode". We have no way to type it, so give up cleanly.
			emit_error("login_pin", "The PS5 asks for a passcode for Remote Play. Turn off the console passcode and try again.");
			chiaki_session_stop(&g_session);
			break;
		case CHIAKI_EVENT_NICKNAME_RECEIVED:
			break;
		case CHIAKI_EVENT_QUIT:
		{
			char buf[1024] = "{\"event\":\"quit\",\"reason\":";
			json_str(buf, sizeof(buf), chiaki_quit_reason_string(event->quit.reason));
			json_append(buf, sizeof(buf), ",\"code\":%d,\"detail\":", (int)event->quit.reason);
			json_str(buf, sizeof(buf), event->quit.reason_str ? event->quit.reason_str : "");
			if(g_app_reason)
				json_append(buf, sizeof(buf), ",\"appReason\":\"%08x\"", g_app_reason);
			json_append(buf, sizeof(buf), "}");
			emit_json(buf);
			g_session_quit = true;
			break;
		}
		default:
			break;
	}
}

// Reads stdin lines until "stop" or EOF, then stops the session.
static void *stdin_thread_func(void *user)
{
	(void)user;
	char line[256];
	while(fgets(line, sizeof(line), stdin))
	{
		if(strncmp(line, "stop", 4) == 0)
			break;
		if(strncmp(line, "idr", 3) == 0)
			chiaki_session_request_idr(&g_session);
	}
	chiaki_session_stop(&g_session);
	return NULL;
}

static int cmd_stream(int argc, char **argv)
{
	const char *host = arg_value(argc, argv, "--host");
	ChiakiConnectInfo info;
	memset(&info, 0, sizeof(info));
	if(!host
		|| !hex_decode(arg_value(argc, argv, "--regist-key"), (uint8_t *)info.regist_key, sizeof(info.regist_key))
		|| !hex_decode(arg_value(argc, argv, "--rp-key"), info.morning, sizeof(info.morning)))
	{
		emit_error("usage", "stream needs --host, --regist-key and --rp-key");
		return 2;
	}

	ChiakiTarget target = parse_target(arg_value(argc, argv, "--target"));
	const char *res_s = arg_value(argc, argv, "--res");
	const char *fps_s = arg_value(argc, argv, "--fps");
	const char *bitrate_s = arg_value(argc, argv, "--bitrate");
	int res = res_s ? atoi(res_s) : 1080;
	ChiakiVideoResolutionPreset preset =
		res <= 360 ? CHIAKI_VIDEO_RESOLUTION_PRESET_360p :
		res <= 540 ? CHIAKI_VIDEO_RESOLUTION_PRESET_540p :
		res <= 720 ? CHIAKI_VIDEO_RESOLUTION_PRESET_720p :
		CHIAKI_VIDEO_RESOLUTION_PRESET_1080p;
	ChiakiVideoFPSPreset fps = (fps_s && atoi(fps_s) <= 30) ? CHIAKI_VIDEO_FPS_PRESET_30 : CHIAKI_VIDEO_FPS_PRESET_60;

	info.ps5 = chiaki_target_is_ps5(target);
	info.host = host;
	chiaki_connect_video_profile_preset(&info.video_profile, preset, fps);
	// Always H.264: every viewer's browser decodes it, and so do WebCodecs on the sharer's PC.
	info.video_profile.codec = CHIAKI_CODEC_H264;
	if(bitrate_s)
		info.video_profile.bitrate = (unsigned)atoi(bitrate_s);
	info.video_profile_auto_downgrade = true;
	info.enable_keyboard = false;
	info.enable_dualsense = false;
	info.audio_video_disabled = CHIAKI_NONE_DISABLED;
	info.auto_regist = false;
	info.holepunch_session = NULL;
	info.rudp_sock = NULL;
	info.packet_loss_max = 0.05;
	info.enable_idr_on_fec_failure = true;

	ChiakiErrorCode err = chiaki_session_init(&g_session, &info, &g_log);
	if(err != CHIAKI_ERR_SUCCESS)
	{
		emit_error("session_init", chiaki_error_string(err));
		return 1;
	}
	chiaki_session_set_event_cb(&g_session, event_cb, NULL);
	chiaki_session_set_video_sample_cb(&g_session, video_sample_cb, NULL);
	ChiakiAudioSink sink = { 0 };
	sink.header_cb = audio_header_cb;
	sink.frame_cb = audio_frame_cb;
	chiaki_session_set_audio_sink(&g_session, &sink);

	char started[256];
	snprintf(started, sizeof(started),
		"{\"event\":\"starting\",\"width\":%u,\"height\":%u,\"fps\":%u,\"bitrate\":%u}",
		info.video_profile.width, info.video_profile.height, info.video_profile.max_fps, info.video_profile.bitrate);
	emit_json(started);

	err = chiaki_session_start(&g_session);
	if(err != CHIAKI_ERR_SUCCESS)
	{
		emit_error("session_start", chiaki_error_string(err));
		chiaki_session_fini(&g_session);
		return 1;
	}

	// The controller stays idle: the friend plays on their own controller; we only watch.
	ChiakiControllerState idle;
	chiaki_controller_state_set_idle(&idle);
	chiaki_session_set_controller_state(&g_session, &idle);

	ChiakiThread stdin_thread;
	chiaki_thread_create(&stdin_thread, stdin_thread_func, NULL);

	chiaki_session_join(&g_session);
	chiaki_session_fini(&g_session);
	emit_json("{\"event\":\"stopped\"}");
	// stdin_thread may still block in fgets; the process exits right after this anyway.
	return 0;
}

// ---------------------------------------------------------------- main

int main(int argc, char **argv)
{
#ifdef _WIN32
	_setmode(_fileno(stdout), _O_BINARY);
	_setmode(_fileno(stdin), _O_BINARY);
#endif
	setvbuf(stdout, NULL, _IOFBF, 1 << 16);

	if(argc < 2)
	{
		fprintf(stderr, "usage: fluxer-ps-remote discover|register|wakeup|stream [options]\n");
		return 2;
	}

	const char *verbose = getenv("FLUXER_PS_REMOTE_VERBOSE");
	chiaki_log_init(&g_log, verbose && *verbose ? CHIAKI_LOG_ALL : (CHIAKI_LOG_INFO | CHIAKI_LOG_WARNING | CHIAKI_LOG_ERROR), log_cb, NULL);
	chiaki_mutex_init(&g_out_mutex, false);

	ChiakiErrorCode err = chiaki_lib_init();
	if(err != CHIAKI_ERR_SUCCESS)
	{
		emit_error("lib_init", chiaki_error_string(err));
		return 1;
	}

	int r;
	const char *cmd = argv[1];
	if(strcmp(cmd, "discover") == 0)
		r = cmd_discover(argc - 2, argv + 2);
	else if(strcmp(cmd, "register") == 0)
		r = cmd_register(argc - 2, argv + 2);
	else if(strcmp(cmd, "wakeup") == 0)
		r = cmd_wakeup(argc - 2, argv + 2);
	else if(strcmp(cmd, "stream") == 0)
		r = cmd_stream(argc - 2, argv + 2);
	else
	{
		fprintf(stderr, "unknown command %s\n", cmd);
		r = 2;
	}
	fflush(stdout);
	return r;
}
