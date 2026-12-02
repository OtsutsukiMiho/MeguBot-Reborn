const consoleAuthorization = require('../../adapters/discord/console-authorization');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

// Two copies of the bot running on one token both receive every event and both
// answer it, which in Discord reads as the bot replying twice. Neither process
// can see its twin, so each one stamps who it is.
//
// The boot line below carries it, and so does every slash command — into
// audit_logs, which lives in the shared database. That is the part that matters:
// two instances deployed in different places have console logs nobody can put
// side by side, but they write to the same table, so a duplicate shows up there
// as two rows for one invocation with two different stamps.
const INSTANCE = `${os.hostname()}#${process.pid}.${crypto.randomBytes(2).toString('hex')}`;
let roleSyncWorker = null;

if (fs.existsSync('.env')) {
	require('dotenv').config();
}
const { Client, ActivityType, ChannelType, Collection, Events, GatewayIntentBits, MessageFlags, PermissionFlagsBits, Partials, EmbedBuilder, Routes, AuditLogEvent, ActionRowBuilder, ButtonBuilder, ButtonStyle, ModalBuilder, TextInputBuilder, TextInputStyle } = require('discord.js');
const { getVoiceConnection } = require('@discordjs/voice');
const { getOrCreateVoiceConnection, getReadyVoiceConnection, getActiveVoiceSession, isSameVoiceSession } = require('./voice_connection.js');
const {
	isGlobalBlock,
	isSevereRateLimit,
	createBlockGuard,
	guardRestClient,
	recordInvalidRequestWarning,
	createInvalidRequestDiagnostics,
	INVALID_REQUEST_WARNING_INTERVAL,
	INVALID_REQUEST_STOP_THRESHOLD,
	BLOCK_EXIT_CODE,
	BLOCK_TRIP_ERROR,
} = require('../../adapters/discord/rate-limit.js');
const DISCORD_TEST_MODE = process.env.MEGU_DISCORD_TEST_MODE === '1';
const DISCORD_TEST_GUILD_ID = String(process.env.MEGU_DISCORD_TEST_GUILD_ID || '');
const DISCORD_TEST_CHANNEL_ID = String(process.env.MEGU_DISCORD_TEST_CHANNEL_ID || '');
const client = new Client({
	intents: DISCORD_TEST_MODE ? [GatewayIntentBits.Guilds] : [
		GatewayIntentBits.Guilds,
		GatewayIntentBits.GuildMessages,
		GatewayIntentBits.GuildMembers,
		GatewayIntentBits.GuildModeration,
		GatewayIntentBits.GuildInvites,
		GatewayIntentBits.GuildVoiceStates,
		GatewayIntentBits.GuildMessageReactions,
		GatewayIntentBits.DirectMessageReactions,
		GatewayIntentBits.MessageContent,
	],
	partials: [Partials.Message, Partials.Channel, Partials.Reaction],

	// discord.js's REST defaults are tuned for a bot with an IP to itself. This
	// one shares an egress IP on a cloud tier, and Cloudflare polices datacenter
	// ranges by IP, so the defaults are the wrong end of every trade-off here.
	//
	// `rejectOnRateLimit` is the one that matters, and it is not a tuning knob —
	// it is the difference between a bot that stops when it is refused and one
	// that cannot. Read what @discordjs/rest does with an unexpected 429
	// (RequestManager, `runRequest`):
	//
	//     await sleep(retryAfter);
	//     return this.runRequest(routeId, url, options, requestData, retries);
	//
	// `retries` is passed through unchanged, not incremented. There is no cap on
	// that path: as long as Discord keeps answering 429, that call sleeps and
	// sends again, forever. A Cloudflare block answers 429 to everything, so
	// every in-flight request in this process turns into a permanent retry loop
	// against an IP that is banned *because of traffic* — and the promise never
	// settles, so no `.catch()` anywhere above it ever runs. That is why the
	// block kept renewing itself and why nothing in the logs explained it.
	//
	// Rejecting instead hands the failure back to the caller, which is what lets
	// the guard below see it and shut the process up.
	//
	// The other two are ordinary caution: `retries: 3` makes one failed request
	// into three, and 50 requests a second is the ceiling for a bot alone on its
	// address, which this one is not.
	rest: {
		retries: 1,
		globalRequestsPerSecond: 25,
		invalidRequestWarningInterval: INVALID_REQUEST_WARNING_INTERVAL,
		rejectOnRateLimit: (data) => shouldStopForRateLimit(data),
		...(process.env.DISCORD_REST_ENDPOINT || process.env.DISCORD_API_ENDPOINT ? {
			api: (process.env.DISCORD_REST_ENDPOINT || process.env.DISCORD_API_ENDPOINT).replace(/\/v\d+$/, ''),
		} : {}),
		...(process.env.DISCORD_PROXY_SECRET ? {
			headers: { 'x-proxy-secret': process.env.DISCORD_PROXY_SECRET },
		} : {}),
	},
});

// Which rate limits get waited out and which have to fail is decided by
// isSevereRateLimit — see adapters/discord/rate-limit.js for why the default
// behaviour cannot be used here. This end is the policy that follows from it:
// say so in the logs, and treat a run of them as the block arriving.
const SEVERE_429_WINDOW_MS = 60 * 1000;
const SEVERE_429_LIMIT = 3;
let severeRateLimits = [];

function shouldStopForRateLimit(data) {
	if (!isSevereRateLimit(data)) return false;

	const isGlobal = Boolean(data.global) || data.scope === 'global';
	BotLogs('SYSTEM', `${COLOR.yellow}[Discord Rate Limit] ${data.method} ${data.route} — ${data.timeToReset}ms${isGlobal ? ' (GLOBAL)' : ''}. Failing the call rather than retrying into it.`);

	// One of these can be a coincidence. Three inside a minute is a pattern, and
	// stopping voluntarily for fifteen minutes is enormously cheaper than being
	// stopped involuntarily for an hour.
	const now = Date.now();
	severeRateLimits = severeRateLimits.filter(at => now - at < SEVERE_429_WINDOW_MS);
	severeRateLimits.push(now);
	if (severeRateLimits.length >= SEVERE_429_LIMIT && !discordBlock.blocked()) {
		BotLogs('SYSTEM', `${COLOR.red}${severeRateLimits.length} severe rate limits in the last minute. Backing off before Discord does it for us.`);
		severeRateLimits = [];
		if (discordBlock.trip()) {
			healthLog.record({
				kind: 'invalid_requests',
				instance: INSTANCE,
				service: 'Discord Bot',
				detail: `three severe 429 responses in one minute; last route ${data.method || 'UNKNOWN'} ${data.route || 'unknown'}`,
			});
		}
	}

	return true;
}

let customReadyTimestamp = Date.now();
const restartFlagPath = path.join(__dirname, '../database/data/restart_flag.json');
try {
	if (fs.existsSync(restartFlagPath)) {
		const flagData = JSON.parse(fs.readFileSync(restartFlagPath, 'utf8'));
		if (flagData.is_restarting && flagData.original_ready_timestamp) {
			customReadyTimestamp = flagData.original_ready_timestamp;
		}
		fs.writeFileSync(restartFlagPath, JSON.stringify({ is_restarting: false }, null, 4));
	}
}
catch {
	// Ignore
}
client.customReadyTimestamp = customReadyTimestamp;

const { BotLogs, COLOR: COLOR, parseReactionRolesMap } = require('./bot_functions.js');
const database = require('../database/database.js');
const { SERVER_LANG_KEY } = require('../../core/server-lang.js');
const healthLog = require('../../adapters/health/health-log.js');
const { handleThreadPayment } = require('../../adapters/discord/thread-pay.js');

// The web process has had this guard since the outage. The bot never did, and
// the bot is the process that talks to Discord constantly — so while the site
// was correctly showing "we are blocked, do not retry", this half of the deploy
// was still editing a heartbeat message, pulling audit logs on every event and
// fetching member rosters, straight into a ban that lengthens under traffic.
// Every one of those calls was wrapped in `.catch(() => undefined)`, so nothing
// was logged and nothing ever noticed.
//
// Everything below exists to make that impossible: ask before calling, and hand
// every failure to the guard instead of swallowing it.
const discordBlock = createBlockGuard({
	onTrip: (seconds) => {
		BotLogs('SYSTEM', `${COLOR.red}Discord has blocked this server's IP. Pausing every Discord call for ${Math.round(seconds / 60)} minutes — see DISCORD-RATE-LIMITS.md.`);
		if (process.send) {
			try { process.send({ type: 'discord_block', untilMs: discordBlock.blockedUntil() }); }
			catch { }
		}
	},
});

// This is the process-wide circuit breaker. Feature code still uses
// discordCall() when it wants a shaped fallback, but even an older/direct call
// cannot reach the network during a live block or swallow the refusal before
// the guard sees it.
guardRestClient(client.rest, discordBlock);
const invalidRequestDiagnostics = createInvalidRequestDiagnostics();

// A child that starts mid-block comes up believing nothing is wrong. The
// supervisor is the only thing here that outlives a restart, so ask it.
if (process.send) {
	try { process.send({ type: 'discord_block_query' }); }
	catch { }
}

/**
 * The one way this process is allowed to call Discord.
 *
 * Skips the call outright while blocked, and feeds anything that fails to the
 * guard so the first refusal shuts the rest of the process up rather than being
 * swallowed by a `.catch(() => undefined)` and repeated by the next caller.
 *
 * Returns `fallback` in both cases, so callers keep the shape they had when
 * they were catching failures themselves.
 */
async function discordCall(label, run, fallback = undefined) {
	if (discordBlock.blocked()) return fallback;
	try {
		return await run();
	}
	catch (error) {
		if (error?.[BLOCK_TRIP_ERROR] || discordBlock.record(error)) {
			BotLogs('SYSTEM', `${COLOR.red}Blocked by Discord while ${label}. Everything else is paused too.`);
			// Edge-triggered: record() is only truthy the first time it
			// recognises a block, so a burst of refused calls writes one row.
			// The supervisor logs the exit; this is the half that knows what
			// Discord actually said, and which call was refused.
			healthLog.record({
				kind: 'block',
				instance: INSTANCE,
				service: 'Discord Bot',
				detail: `blocked while ${label}: ${error && error.message ? error.message : String(error)}`,
			});
		}
		return fallback;
	}
}

/** Audit-log reads happen on nearly every moderation event, so they get a name. */
function guardedAuditLogs(guild, options) {
	return discordCall('reading audit logs', () => guild.fetchAuditLogs(options), null);
}

/**
 * Append this process's identity to an audit line, so `npm run bot:instances`
 * can tell one copy of the bot from another.
 *
 * Only slash commands carried the stamp at first, and slash commands turned out
 * to be far too rare to answer with — thirty days of them was twenty-one rows,
 * and a whole day could pass with none, which reads in the audit as "nothing is
 * running" when the bot is up and busy. TTS is the opposite: it fires twenty-odd
 * times a day on ordinary use, so stamping it is what makes the question
 * answerable at all.
 *
 * Anything written often enough to be a useful sample should go through here.
 */
function stamp(details) {
	return `${details} [${INSTANCE}]`;
}

// `GET /guilds/{id}/members?limit=1000` is the single most expensive thing this
// bot asks Discord for, and the dashboard used to ask for it twice on every page
// load: once to render the server overview, once more when the Member Manager
// tab opened. Three refreshes was six full roster pulls, uncached, on one of the
// tightest per-guild buckets there is.
//
// A minute of staleness is invisible in a settings dashboard and turns a burst
// of refreshes into one request. On failure — including while blocked — the last
// good roster is served rather than nothing, because a stale member list is a
// far better answer than an empty one.
const ROSTER_TTL_MS = 60 * 1000;
const rosterCache = new Map();

function discordUserAssetUrl(userId, hash, asset, size) {
	if (!userId || !hash) return null;
	const extension = String(hash).startsWith('a_') ? 'gif' : 'png';
	return `https://cdn.discordapp.com/${asset}/${userId}/${hash}.${extension}?size=${size}`;
}

function accentColorHex(value) {
	if (value === undefined || value === null || value === '') return null;
	if (!Number.isFinite(Number(value))) return null;
	return `#${Number(value).toString(16).padStart(6, '0')}`;
}

function mapRawMember(m) {
	const u = m.user || {};
	return {
		id: u.id,
		username: u.username || 'Unknown',
		displayName: m.nick || u.global_name || u.username || 'Unknown',
		avatar: u.avatar
			? discordUserAssetUrl(u.id, u.avatar, 'avatars', 128)
			: `https://cdn.discordapp.com/embed/avatars/${Number(u.discriminator || 0) % 5}.png`,
		banner: discordUserAssetUrl(u.id, u.banner, 'banners', 512),
		accentColor: accentColorHex(u.accent_color),
		isBot: !!u.bot,
		roles: Array.isArray(m.roles) ? m.roles : [],
	};
}

async function fetchGuildRoster(guildId, query = '') {
	const key = `${guildId}:${query}`;
	const cached = rosterCache.get(key);
	if (cached && Date.now() - cached.at < ROSTER_TTL_MS) return cached.members;

	const raw = await discordCall('listing server members', () => (query
		? client.rest.get(Routes.guildMembersSearch(guildId), { query: new URLSearchParams({ query, limit: '100' }) })
		: client.rest.get(Routes.guildMembers(guildId), { query: new URLSearchParams({ limit: '1000' }) })
	), null);

	if (!Array.isArray(raw) || raw.length === 0) return cached ? cached.members : null;

	const members = raw.map(mapRawMember);
	if (rosterCache.size > 50) rosterCache.clear();
	rosterCache.set(key, { at: Date.now(), members });
	return members;
}

/**
 * The dashboard's shape of a member list, read out of the gateway cache.
 *
 * discord.js already holds these — they arrived over the websocket under the
 * GuildMembers intent and cost Discord nothing to read again. `fetchGuildRoster`
 * above is the same answer bought with `GET /guilds/{id}/members?limit=1000`,
 * the most expensive request this bot makes, so both roster screens now ask
 * here first and fall back to one capped `members.fetch` only when the cache is
 * genuinely empty — a fresh boot, or a guild large enough that the gateway did
 * not send everyone.
 *
 * That leaves `fetchGuildRoster` with no callers. It is kept rather than
 * deleted because its one-minute cache and serve-the-last-good-roster-while-
 * blocked behaviour are the answer if the gateway cache ever proves too thin
 * here — but nothing reaches it today, and anything that calls it again is
 * choosing the expensive route on purpose.
 *
 * `query` filters in memory. A search box that goes to Discord per search is a
 * request per keystroke on a per-guild bucket, and the answer was usually
 * already local.
 */
function mapGuildMembers(guild, query = '') {
	const needle = String(query || '').trim().toLowerCase();
	return Array.from(guild.members.cache.values())
		.filter((m) => {
			if (!needle) return true;
			const u = m.user || {};
			return (m.displayName || '').toLowerCase().includes(needle)
				|| (u.username || '').toLowerCase().includes(needle)
				|| (u.globalName || '').toLowerCase().includes(needle)
				|| m.id.includes(needle);
		})
		.map((m) => {
			const u = m.user || {};
			return {
				id: m.id,
				username: u.username || 'Unknown',
				displayName: m.displayName || u.globalName || u.username || 'Unknown',
				avatar: (m.displayAvatarURL && m.displayAvatarURL({ size: 128 })) || u.defaultAvatarURL || null,
				banner: (u.bannerURL && u.bannerURL({ size: 512 })) || discordUserAssetUrl(u.id, u.banner, 'banners', 512),
				accentColor: u.hexAccentColor || accentColorHex(u.accentColor),
				isBot: Boolean(u.bot),
				roles: Array.from(m.roles.cache.keys()).filter(id => id !== guild.id),
			};
		});
}

// In-flight deduplication and 5-minute cooldown for Gateway member fetches
const MEMBER_FETCH_COOLDOWN_MS = 5 * 60 * 1000;
const memberFetchCooldownMap = new Map();
const pendingMemberFetches = new Map();

async function ensureGuildMembersCached(guild, { limit = 100, query = '' } = {}) {
	if (!guild) return;
	if (discordBlock.blocked()) return;

	const guildId = guild.id;
	const isSearch = Boolean(query && query.trim());
	const key = isSearch ? `${guildId}:search:${query.trim().toLowerCase()}` : guildId;

	// Cooldown check: do not re-request from Discord if fetched within last 5 minutes
	const lastFetch = memberFetchCooldownMap.get(key);
	if (lastFetch && (Date.now() - lastFetch < MEMBER_FETCH_COOLDOWN_MS)) {
		return;
	}

	// In-flight Deduplication: share the same running promise across concurrent callers
	if (pendingMemberFetches.has(key)) {
		try {
			await pendingMemberFetches.get(key);
		} catch { }
		return;
	}

	const fetchPromise = (async () => {
		try {
			await discordCall(
				isSearch ? 'searching server members over gateway' : 'caching server members for dashboard',
				() => (isSearch
					? guild.members.fetch({ query: query.trim(), limit: Math.min(limit, 50), time: 3000 })
					: guild.members.fetch({ limit: Math.min(limit, 100), time: 3000 })),
				null,
			);
			memberFetchCooldownMap.set(key, Date.now());
		} finally {
			pendingMemberFetches.delete(key);
		}
	})();

	pendingMemberFetches.set(key, fetchPromise);
	try {
		await fetchPromise;
	} catch { }
}

// The online-ping status message. Boot-time Discord work has to be cheap enough
// to survive a restart loop, and this used to be four calls every single boot:
// fetch the channel, fetch ten messages, `bulkDelete` them, post a new one.
// bulkDelete is one of the most tightly limited routes there is, and on a host
// that restarts on deploy, on crash and on wake from idle, "every boot" is a lot
// of boots.
//
// Now it looks for the message it left last time and edits that. Two calls, no
// deletes, and nothing accumulates in the channel — which is why it recognises
// its own message rather than remembering an id: a cloud filesystem does not
// survive the restart either, so anything written down would be gone exactly
// when it was needed.
const ONLINE_PING_CHANNEL_ID = '1225208114941399110';

function onlinePingText() {
	return `🟢 **Megu is Online!**\nLast Checked: ${new Date().toLocaleTimeString()}\nPing: ${client.ws.ping}ms`;
}

async function startOnlinePing() {
	const channel = await discordCall('fetching the status channel', () => client.channels.fetch(ONLINE_PING_CHANNEL_ID), null);
	if (!channel) return;

	const recent = await discordCall('looking for the last status message', () => channel.messages.fetch({ limit: 5 }), null);
	const statusMessage = recent ? recent.find(m => m.author?.id === client.user.id) : null;

	// Stamped once, on ready, and never again. Discord presence and the web
	// health endpoint are the real liveness signals; the loop that used to keep
	// this timestamp fresh edited one message about ten thousand times a day and
	// is exactly the sustained traffic DISCORD-RATE-LIMITS.md rule 1 forbids.
	//
	// Nothing is kept from this call. The result was previously captured for a
	// heartbeat that no longer exists, which read as though a follow-up were
	// still coming.
	if (statusMessage) {
		await discordCall('updating the status message', () => statusMessage.edit(onlinePingText()));
	}
	else {
		await discordCall('posting the status message', () => channel.send(onlinePingText()), null);
	}
}

client.honeypots = new Map();
client.ttsChannels = new Map();
client.automodConfigs = new Map();
const userTtsHistoryMap = new Map();

function logVoiceConnectionError({ error, guildName, guildId, channelName, channelId, status, phase }) {
	const where = `${guildName || guildId || 'unknown guild'} / ${channelName || channelId || 'unknown channel'}`;
	const detail = String(error?.message || error || 'Unknown voice connection error').replace(/[\r\n]+/g, ' ').slice(0, 500);
	BotLogs('SYSTEM', `${COLOR.red}Voice connection error ${COLOR.gray}[${where}; ${phase || status || 'unknown'}]${COLOR.red}: ${COLOR.white}${detail}`);
}

function getOrCreateConnection(guild, channel) {
	let connection = getVoiceConnection(guild.id);
	const queue = require('./audio_queue.js').audioQueueManager.getQueue(guild.id);
	const wrongChannel = connection && channel && String(connection.joinConfig?.channelId || '') !== String(channel.id);
	if (wrongChannel && queue.length > 0) return connection;
	if (channel) {
		try {
			connection = getOrCreateVoiceConnection(guild, channel, { onError: logVoiceConnectionError }).connection;
		}
		catch (error) {
			BotLogs(guild.name, `${COLOR.red}Failed to establish voice connection: ${error.toString()}`);
			return null;
		}
	}
	return connection;
}

// Called once per guild on every ready, and again whenever a channel empties.
//
// Voice joins do NOT go through `guardRestClient()`: they send gateway opcode
// 4, not a REST request,
// so the process-wide circuit breaker never sees it. That left this as the one
// path still talking to Discord during a block — and it is boot-time work, so a
// restart loop ran it on every attempt, once per guild.
//
// It is also bounded by "how many voice channels does this server have" rather
// than by anything we control, which is the shape rule 7 warns about.
const AUTO_JOIN_SCAN_LIMIT = 25;

async function autoJoinActiveVC(guild) {
	if (discordBlock.blocked()) return false;
	const { audioQueueManager } = require('./audio_queue.js');
	if (audioQueueManager.getQueue(guild.id).length > 0) return false;

	let scanned = 0;
	const waitingRoomId = await database.getGuildVar(guild.id, 'tts_waiting_room_channel_id');
	const voiceChannels = guild.channels.cache.filter(channel => channel.type === 2 && channel.id !== waitingRoomId);
	for (const [, voiceChannel] of voiceChannels) {
		if (++scanned > AUTO_JOIN_SCAN_LIMIT) break;
		if (guild.afkChannelId && voiceChannel.id === guild.afkChannelId) continue;
		if (voiceChannel.members.size >= 1 && !(voiceChannel.members.size === 1 && voiceChannel.members.has(guild.members.me.id))) {
			try {
				await getReadyVoiceConnection(guild, voiceChannel, { onError: logVoiceConnectionError });
				BotLogs(guild.name, `${COLOR.blue}Joining Active VC ${COLOR.gray}[${COLOR.white}${voiceChannel.name}${COLOR.gray}]`);
				return true;
			}
			catch (error) {
				BotLogs('SYSTEM', `${COLOR.red}---------------------------------------------------------------`);
				BotLogs('SYSTEM', `${COLOR.red}Error Occurred: ${COLOR.white}"${error.toString().replace(/^Error: /, '')}" ${COLOR.red}from ${COLOR.white}"${path.basename(__filename)}"`);
				BotLogs('SYSTEM', `${COLOR.red}---------------------------------------------------------------`);
			}
		}
	}
	return false;
}

client.once(Events.ClientReady, async (readyClient) => {
	BotLogs('Bot', `${COLOR.green}Discord client connected -> ${COLOR.white}${readyClient.user.tag}`);
	// If you see this line twice for one deploy, or once here and once in
	// another host's log, that is the bot answering twice.
	BotLogs('Bot', `${COLOR.green}Gateway instance ${COLOR.white}${INSTANCE}${COLOR.reset} — one token, one of these. Two means duplicate replies.`);
	if (process.env.MEGU_YOUTUBE_ENABLED === '1') {
		try {
			const { audioQueueManager } = require('./audio_queue.js');
			audioQueueManager.youtubeReady = false;
			await audioQueueManager.youtubeProvider.checkDigest(process.env.MEGU_YOUTUBE_YTDLP_SHA256);
			const version = await audioQueueManager.youtubeProvider.checkBinary();
			const runtime = await audioQueueManager.youtubeProvider.checkRuntime();
			const ffmpegPath = require('ffmpeg-static');
			if (!ffmpegPath || !fs.existsSync(ffmpegPath)) throw new Error('the packaged FFmpeg executable was not found');
			const runtimeVersion = String(runtime.version).replace(/[\r\n]/g, ' ').slice(0, 120);
			audioQueueManager.youtubeReady = true;
			BotLogs('YouTube', `${COLOR.green}Playback dependencies ready ${COLOR.gray}(yt-dlp ${COLOR.white}${version}${COLOR.gray}, SHA-256 verified, ${runtime.name} ${COLOR.white}${runtimeVersion}${COLOR.gray}, FFmpeg packaged)`);
		}
		catch (error) {
			BotLogs('YouTube', `${COLOR.red}MEGU_YOUTUBE_ENABLED=1 but playback dependencies are unavailable: ${String(error?.message || error).replace(/[\r\n]/g, ' ').slice(0, 300)}. Disable the flag or configure the pinned yt-dlp digest, YT_DLP_PATH, and YT_DLP_JS_RUNTIME.`);
		}
	}

	await database.initDatabase();
	if (DISCORD_TEST_MODE) {
		try {
			const core = require('../../core/index.js');
			core.setLogger((scope, message) => BotLogs(scope, message));
			await core.initCoreSchema();
			BotLogs('Megu', `${COLOR.yellow}Discord test mode: only /pay in ${DISCORD_TEST_GUILD_ID}/${DISCORD_TEST_CHANNEL_ID}`);
		}
		catch (error) {
			BotLogs('Megu', `${COLOR.red}Test-mode core init failed: ${error.message}`);
		}
		return;
	}

	// Megu chases unpaid shares by DM. Core decides who and what to say; the
	// sender only opens the conversation.
	try {
		const core = require('../../core/index.js');
		const reminderSender = require('../../adapters/discord/reminder-sender.js');
		core.setLogger((scope, message) => BotLogs(scope, message));
		await core.initCoreSchema();
		if (process.env.MEGU_TEAM_ROLE_SYNC_ENABLED === '1') {
			roleSyncWorker ||= require('../../adapters/discord/server-role-sync').createRoleSyncWorker({ client, discordCall, log: message => BotLogs('Megu', message) });
			roleSyncWorker.start();
		}
		reminderSender.start(client, {
			baseUrl: process.env.FRONTEND_URL || '',
			intervalMs: Number(process.env.MEGU_REMINDER_INTERVAL_MS) || undefined,
			// A sweep is one DM per person in a loop. It is the largest burst
			// this bot ever produces, so it asks before starting and stops the
			// moment Discord refuses one.
			isBlocked: () => discordBlock.blocked(),
			recordFailure: (error) => discordBlock.record(error),
		});
		BotLogs('Megu', `${COLOR.green}Reminder loop armed on ${COLOR.white}${core.db.describe()}`);
	}
	catch (error) {
		BotLogs('Megu', `${COLOR.red}Reminder loop not started: ${error.message}`);
	}

	try {
		client.honeypots = await database.getAllHoneypots();
		BotLogs('Bot', `${COLOR.green}Cached honeypots ${COLOR.gray}(${COLOR.white}${client.honeypots.size} channels${COLOR.gray})`);
	}
	catch (error) {
		BotLogs('Bot', `${COLOR.red}Failed to cache honeypots: ${error.message}`);
	}

	try {
		client.ttsChannels = await database.getAllTtsChannels();
		BotLogs('Bot', `${COLOR.green}Cached TTS channels ${COLOR.gray}(${COLOR.white}${client.ttsChannels.size} channels${COLOR.gray})`);
	}
	catch (error) {
		BotLogs('Bot', `${COLOR.red}Failed to cache TTS channels: ${error.message}`);
	}

	try {
		client.automodConfigs = await database.getAllAutoModConfigs();
		BotLogs('Bot', `${COLOR.green}Cached AutoMod profiles ${COLOR.gray}(${COLOR.white}${client.automodConfigs.size} servers${COLOR.gray})`);
	}
	catch (error) {
		BotLogs('Bot', `${COLOR.red}Failed to cache AutoMod profiles: ${error.message}`);
	}

	for (const [, guild] of readyClient.guilds.cache) {
		const botMember = guild.members.me;
		let joined = false;

		if (botMember && botMember.voice && botMember.voice.channel) {
			const voiceChannel = botMember.voice.channel;

			if (guild.afkChannelId && voiceChannel.id === guild.afkChannelId) continue;
			if (voiceChannel.members.size > 1) {
				try {
					await getReadyVoiceConnection(guild, voiceChannel, { onError: logVoiceConnectionError });
					BotLogs('Bot', `${COLOR.blue}Reconnected voice channel -> ${COLOR.white}${voiceChannel.name} ${COLOR.gray}(${guild.name})`);
					joined = true;
				}
				catch (error) {
					BotLogs('Bot', `${COLOR.red}Failed to reconnect voice channel: ${error.message}`);
				}
			}
		}

		if (!joined) {
			await autoJoinActiveVC(guild);
		}
	}

	const { createReminderRunner } = require('../../adapters/discord/scheduled-reminders.js');
	const reminderTick = createReminderRunner({
		database,
		isBlocked: () => discordBlock.blocked(),
		onError: (error, reminder, stage) => BotLogs('SYSTEM', `Reminder ${reminder?.id ?? 'tick'} ${stage}: ${String(error)}`),
		deliver: async (r) => {
			let failure;
			const guild = await discordCall('delivering a reminder', async () => {
				try {
					const destination = client.guilds.cache.get(r.guild_id) || await client.guilds.fetch(r.guild_id);
					const channel = destination.channels.cache.get(r.channel_id) || await destination.channels.fetch(r.channel_id);
					if (!channel || typeof channel.send !== 'function') throw Object.assign(new Error('Reminder channel is unavailable'), { code: 10003 });
					await channel.send(`⏰ <@${r.user_id}>, **Reminder:** ${r.message}`);
					return destination;
				}
				catch (error) { failure = error; throw error; }
			}, null);
			if (!guild) throw failure || new Error('Reminder delivery deferred by Discord guard');
			return guild;
		},
		afterDelivery: async (r, guild) => {
			const member = await discordCall('fetching a reminder recipient', () => guild.members.fetch(r.user_id));
			const botMember = guild.members.me;

			if (member && member.voice && member.voice.channel && botMember && botMember.voice && botMember.voice.channel && member.voice.channel.id === botMember.voice.channel.id) {
				const { addToQueue, generateUUID } = require('./audio_queue.js');
				const connection = getOrCreateConnection(guild, botMember.voice.channel);

				if (connection) {
					const nick = await database.getUserNick(guild.id, r.user_id);
					const entry = {
						uuid: generateUUID(),
						name: `เตือนความจำคุณ ${nick} ${r.message}`,
						lang: 'th',
						type: 'GOOGLE_TTS',
						guild: guild,
						sender: client.user,
						voice_channel: botMember.voice.channel,
						connection: connection,
					};
					addToQueue(guild.id, entry);
				}
			}
		},
	});
	setInterval(reminderTick, 5000);
});

client.commands = new Collection();

const foldersPath = path.join(__dirname, '../../commands');
const commandFolders = fs.readdirSync(foldersPath);
for (const folder of commandFolders) {
	const commandsPath = path.join(foldersPath, folder);
	const commandFiles = fs.readdirSync(commandsPath).filter((file) => file.endsWith('.js'));
	for (const file of commandFiles) {
		const filePath = path.join(commandsPath, file);
		const command = require(filePath);
		if ('data' in command && 'execute' in command) {
			client.commands.set(command.data.name, command);
			// /event sends DMs from its buttons; they go through the same guard.
			command.useDiscordCall?.(discordCall);
			// And its nudges are DMs of the same shape as every other notice.
			command.useNoticeDelivery?.(notice => require('../../adapters/notifications/discord-delivery').deliverNotice(notice, {
				users: client.users, discordCall, isBlocked: () => discordBlock.blocked(), noticeComponents,
				wait: ms => new Promise(resolve => setTimeout(resolve, ms)),
			}));
			// And reads the language a server chose for its bill cards.
			command.useServerLangReader?.(guildId => database.getGuildVar(guildId, SERVER_LANG_KEY));
		}
		else {
			BotLogs('SYSTEM', `${COLOR.yellow}Warning: The command at ${COLOR.white}${filePath}${COLOR.yellow} is missing a required "data" or "execute" property.`);
		}
	}
}

// ── "Not now, and here is why" ──────────────────────────────────────────────
//
// The due-date DM carries two buttons. The first is an ordinary link to the
// payment screen. The second exists because a reminder offering only one answer
// collects only one: everybody who cannot pay today presses nothing, and the
// organizer is left with an unpaid row and no explanation.
//
// Both are answers to a message Discord pushed to us. Nothing here is on a
// timer and nothing here polls — an interaction arrives, we reply to it once,
// and that reply is the only request made.

const DEFER_BUTTON = 'megu_defer';
const DEFER_MODAL = 'megu_defer_modal';

function noticeComponents(cta, defer, rsvp = null) {
	const buttons = [];
	// With answer buttons drawn below, a link beside them would be a third way to say the same thing.
	if (!rsvp?.code && cta?.url && /^https?:\/\//i.test(String(cta.url))) {
		buttons.push(new ButtonBuilder()
			.setStyle(ButtonStyle.Link)
			.setURL(String(cta.url))
			.setLabel(String(cta.label || 'Pay').slice(0, 80)));
	}
	// Paying without leaving the DM: this opens a modal that takes the slip,
	// handled by /event's component router. First, because it is the answer
	// the reminder is hoping for.
	if (defer?.code && /^[A-Za-z0-9_-]{1,40}$/.test(String(defer.code))) {
		buttons.unshift(new ButtonBuilder()
			.setStyle(ButtonStyle.Primary)
			.setCustomId(`evt:pay:${defer.code}`)
			.setLabel(String(defer.payLabel || 'แนบสลิป').slice(0, 80)));
	}
	if (defer?.participantId) {
		buttons.push(new ButtonBuilder()
			.setStyle(ButtonStyle.Secondary)
			.setCustomId(`${DEFER_BUTTON}:${defer.participantId}:${defer.periodId || '-'}`)
			.setLabel(String(defer.label || 'Not now').slice(0, 80)));
	}
	// Answering "are you joining" without leaving the DM. /event's router again.
	if (rsvp?.code && /^[A-Za-z0-9_-]{1,40}$/.test(String(rsvp.code))) {
		buttons.unshift(
			new ButtonBuilder().setStyle(ButtonStyle.Primary).setCustomId(`evt:rsvpyes:${rsvp.code}`).setLabel(String(rsvp.yesLabel || 'Join').slice(0, 80)),
			new ButtonBuilder().setStyle(ButtonStyle.Secondary).setCustomId(`evt:rsvpno:${rsvp.code}`).setLabel(String(rsvp.noLabel || 'Can\'t join').slice(0, 80)),
		);
	}
	return buttons.length > 0 ? [new ActionRowBuilder().addComponents(buttons)] : [];
}

/**
 * Is the person who pressed the button the person the button was sent to?
 *
 * A DM button can only be pressed by its recipient, but the id travels in the
 * custom_id and a custom_id is client-supplied data. It is checked rather than
 * trusted, so nobody can write an excuse into somebody else's row.
 */
async function pressedByOwner(core, participant, discordUid) {
	if (!participant) return false;
	if (participant.discordUid && String(participant.discordUid) === String(discordUid)) return true;
	if (!participant.userId) return false;
	const identities = await core.users.getIdentities(participant.userId);
	return identities.some(identity => identity.provider === 'discord' && String(identity.providerUid) === String(discordUid));
}

async function openDeferModal(interaction) {
	const [, participantId, periodToken] = interaction.customId.split(':');
	const modal = new ModalBuilder()
		.setCustomId(`${DEFER_MODAL}:${participantId}:${periodToken}`)
		.setTitle('ยังไม่จ่ายตอนนี้')
		.addComponents(new ActionRowBuilder().addComponents(
			new TextInputBuilder()
				.setCustomId('reason')
				.setLabel('บอกเหตุผลสั้น ๆ ได้ไหม')
				.setPlaceholder('เช่น เงินเดือนออกวันที่ 25 เดี๋ยวจ่ายเลย')
				.setStyle(TextInputStyle.Paragraph)
				.setMaxLength(200)
				.setRequired(true),
		));
	await interaction.showModal(modal);
}

async function recordDeferral(interaction) {
	const [, participantId, periodToken] = interaction.customId.split(':');
	const core = require('../../core/index.js');
	const reason = interaction.fields.getTextInputValue('reason');

	const activity = await core.activities.getActivityByParticipant(participantId);
	const participant = activity?.participants.find(p => p.id === participantId) || null;
	if (!await pressedByOwner(core, participant, interaction.user.id)) {
		await interaction.reply({ content: 'รายการนี้ไม่ใช่ของคุณนะ', flags: MessageFlags.Ephemeral }).catch(() => undefined);
		return;
	}

	const deferral = await core.activities.deferPayment({
		activityId: activity.id,
		participantId,
		periodId: periodToken === '-' ? null : periodToken,
		reason,
		source: 'discord',
	});
	// The organizer hears it through the outbox, on whichever channel they
	// chose. It is the whole point of the button: an unpaid row with a reason
	// beside it is a situation, an unpaid row without one is a mystery.
	await core.reminders.announceDeferral({
		activity,
		participantId,
		deferral,
		baseUrl: process.env.FRONTEND_URL || '',
	});

	const back = core.format.formatWhen(deferral.snoozeUntil, 'th', { time: false });
	await interaction.reply({
		content: `รับทราบแล้ว เดี๋ยวเราบอกเจ้าของกิจกรรมให้ว่า "${reason}"\nจะไม่ทวงจนถึง ${back} นะ แต่ยอดนี้ยังค้างอยู่เหมือนเดิม`,
		flags: MessageFlags.Ephemeral,
	});
}

/**
 * Discord closes an interaction that has not been answered within three
 * seconds, and every command here answers only after its database reads —
 * which is why a working command could report "The application did not
 * respond". The work finished; the reply was late, and by then the token was
 * dead.
 *
 * Deferring buys fifteen minutes instead of three seconds. It is armed rather
 * than unconditional because a defer is itself a Discord call and most commands
 * answer instantly: this one only fires for a command that is already going to
 * miss, and costs nothing for the rest.
 *
 * The deferred reply is ephemeral. Ephemerality has to be decided at defer time,
 * before the command has said what it wants, and nearly every command in this
 * bot replies ephemerally already — so on the rare slow public command the
 * answer is seen only by the person who asked, which is a far better outcome
 * than the error they get today.
 *
 * `reply()` is rerouted to `editReply()` for the same reason: a command written
 * against `reply()` would otherwise throw InteractionAlreadyReplied the moment
 * this guard fires, turning a slow command into a broken one.
 */
const INTERACTION_DEADLINE_MS = 2000;

function armInteractionDeadline(interaction) {
	const timer = setTimeout(() => {
		if (interaction.replied || interaction.deferred) return;
		const originalReply = interaction.reply.bind(interaction);
		interaction.deferReply({ flags: MessageFlags.Ephemeral }).then(() => {
			interaction.reply = async (options) => {
				if (interaction.deferred && !interaction.replied) {
					const payload = typeof options === 'string' ? { content: options } : { ...options };
					// Both are fixed by the defer above and rejected here.
					delete payload.flags;
					delete payload.ephemeral;
					return await interaction.editReply(payload);
				}
				return await originalReply(options);
			};
			BotLogs('SYSTEM', `${COLOR.yellow}/${interaction.commandName} took over ${INTERACTION_DEADLINE_MS}ms to answer — deferred to keep the interaction alive.`);
		}).catch(() => undefined);
	}, INTERACTION_DEADLINE_MS);

	if (typeof timer.unref === 'function') timer.unref();
	return () => clearTimeout(timer);
}

client.on(Events.InteractionCreate, async (interaction) => {
	if (DISCORD_TEST_MODE) {
		if (String(interaction.guildId || '') !== DISCORD_TEST_GUILD_ID) return;
		if (String(interaction.channelId || '') !== DISCORD_TEST_CHANNEL_ID) return;
		if (interaction.commandName !== 'pay') return;
	}

	if (interaction.isChatInputCommand()) {
		const command = interaction.client.commands.get(interaction.commandName);
		if (!command) return;

		const stopDeadlineGuard = armInteractionDeadline(interaction);
		try {
			await command.execute(interaction);
			if (interaction.guild) {
				const optsStr = interaction.options.data ? interaction.options.data.map(o => `${o.name}:${o.value}`).join(' ') : '';
				database.logAuditEvent(
					interaction.guild.id,
					'COMMAND_EXEC',
					interaction.user.id,
					interaction.user.username,
					stamp(`Executed /${interaction.commandName} ${optsStr}`.trim()),
					interaction.guild.name
				).catch(() => undefined);
			}
		}
		catch (error) {
			BotLogs('SYSTEM', `${COLOR.red}---------------------------------------------------------------`);
			BotLogs('SYSTEM', `${COLOR.red}Error Occurred: ${COLOR.white}"${error.toString().replace(/^Error: /, '')}" ${COLOR.red}from ${COLOR.white}"${path.basename(__filename)}"`);
			BotLogs('SYSTEM', `${COLOR.red}---------------------------------------------------------------`);
			try {
				if (interaction.replied || interaction.deferred) {
					await interaction.followUp({ content: 'There was an error while executing this command!', flags: MessageFlags.Ephemeral }).catch(() => { });
				}
				else {
					await interaction.reply({ content: 'There was an error while executing this command!', flags: MessageFlags.Ephemeral }).catch(() => { });
				}
			}
			catch { }
		}
		finally {
			stopDeadlineGuard();
		}
	}

	else if (interaction.isAutocomplete()) {
		const command = interaction.client.commands.get(interaction.commandName);
		if (!command) return;

		try {
			await command.autocomplete(interaction);
		}
		catch (error) {
			BotLogs('SYSTEM', `${COLOR.red}---------------------------------------------------------------`);
			BotLogs('SYSTEM', `${COLOR.red}Error Occurred: ${COLOR.white}"${error.toString().replace(/^Error: /, '')}" ${COLOR.red}from ${COLOR.white}"${path.basename(__filename)}"`);
			BotLogs('SYSTEM', `${COLOR.red}---------------------------------------------------------------`);
		}
	}

	// /event: the bill card's buttons and modals, and the "send slip" button on
	// a due-date DM, all carry the `evt:` prefix and belong to the command that
	// drew them.
	else if ((interaction.isButton() || interaction.isModalSubmit() || interaction.isStringSelectMenu() || interaction.isUserSelectMenu())
		&& interaction.customId.startsWith('evt:')) {
		const eventCommand = interaction.client.commands.get('event');
		if (eventCommand?.handleComponent) await eventCommand.handleComponent(interaction);
	}

	else if (interaction.isButton() && interaction.customId.startsWith(`${DEFER_BUTTON}:`)) {
		try {
			await openDeferModal(interaction);
		}
		catch (error) {
			BotLogs('Megu', `${COLOR.red}Could not open the deferral modal: ${error.message}`);
		}
	}

	else if (interaction.isModalSubmit() && interaction.customId.startsWith(`${DEFER_MODAL}:`)) {
		try {
			await recordDeferral(interaction);
		}
		catch (error) {
			BotLogs('Megu', `${COLOR.red}Could not record the deferral: ${error.message}`);
			await interaction.reply({ content: 'บันทึกไม่สำเร็จ ลองใหม่อีกทีนะ', flags: MessageFlags.Ephemeral }).catch(() => undefined);
		}
	}

	else if (interaction.isModalSubmit()) {
		if (interaction.customId.startsWith('welcome_modal_')) {
			const channelId = interaction.customId.split('_')[2];
			const guildId = interaction.guild.id;
			const template = interaction.fields.getTextInputValue('welcome_message_input');

			try {
				await database.setGuildVar(guildId, 'welcome_channel_id', channelId);
				await database.setGuildVar(guildId, 'welcome_message_template', template);

				await interaction.reply({
					content: `✅ **Welcome message setup complete!**\n- Channel: <#${channelId}>\n- Template: \`\`\`${template}\`\`\``,
					flags: MessageFlags.Ephemeral,
				});
				BotLogs(interaction.guild.name, `${COLOR.green}Welcome message channel set to <#${channelId}> and template updated: ${COLOR.white}${template}`);
			}
			catch (error) {
				BotLogs(interaction.guild.name, `${COLOR.red}Error saving welcome template: ${error.toString()}`);
				await interaction.reply({
					content: '❌ **Error saving welcome template.** Please try again.',
					flags: MessageFlags.Ephemeral,
				});
			}
		}
		else if (interaction.customId.startsWith('leave_modal_')) {
			const channelId = interaction.customId.split('_')[2];
			const guildId = interaction.guild.id;
			const template = interaction.fields.getTextInputValue('leave_message_input');

			try {
				await database.setGuildVar(guildId, 'leave_channel_id', channelId);
				await database.setGuildVar(guildId, 'leave_message_template', template);

				await interaction.reply({
					content: `✅ **Leave message setup complete!**\n- Channel: <#${channelId}>\n- Template: \`\`\`${template}\`\`\``,
					flags: MessageFlags.Ephemeral,
				});
				BotLogs(interaction.guild.name, `${COLOR.green}Leave message channel set to <#${channelId}> and template updated: ${COLOR.white}${template}`);
			}
			catch (error) {
				BotLogs(interaction.guild.name, `${COLOR.red}Error saving leave template: ${error.toString()}`);
				await interaction.reply({
					content: '❌ **Error saving leave template.** Please try again.',
					flags: MessageFlags.Ephemeral,
				});
			}
		}
	}

});

client.on(Events.ClientReady, async () => {
	if (DISCORD_TEST_MODE) return;
	// Set once, not on a timer. Discord allows 5 presence updates per 60
	// seconds per session; this used to re-send the same unchanged presence
	// every 5 seconds — 12 a minute, forever — which is a straight 12x overrun
	// and one of the things that got the deploy's IP blocked. discord.js keeps
	// the presence on the client and replays it in the IDENTIFY payload, so a
	// reconnect restores it without us sending anything.
	try {
		if (discordBlock.blocked()) return;
		const config = JSON.parse(fs.readFileSync('./config.json', 'utf8'));
		client.user.setPresence({
			status: 'online',
			activities: [{
				name: `Megu | V ${config.version}`,
				type: ActivityType.Custom,
			}],
		});
	}
	catch (error) {
		BotLogs('SYSTEM', `${COLOR.red}---------------------------------------------------------------`);
		BotLogs('SYSTEM', `${COLOR.red}Error Occurred: ${COLOR.white}"${error.toString().replace(/^Error: /, '')}" ${COLOR.red}from ${COLOR.white}"${path.basename(__filename)}"`);
		BotLogs('SYSTEM', `${COLOR.red}---------------------------------------------------------------`);
	}

	try {
		const config = JSON.parse(fs.readFileSync('./config.json', 'utf8'));
		if (config.online_ping) {
			// One legacy ready stamp only. Presence and /health are the live
			// signals; editing a timestamp forever is unnecessary Discord load.
			startOnlinePing().catch(() => undefined);
		}
	}
	catch (error) {
		BotLogs('SYSTEM', `${COLOR.red}---------------------------------------------------------------`);
		BotLogs('SYSTEM', `${COLOR.red}Error Occurred: ${COLOR.white}"${error.toString().replace(/^Error: /, '')}" ${COLOR.red}from ${COLOR.white}"${path.basename(__filename)}"`);
		BotLogs('SYSTEM', `${COLOR.red}---------------------------------------------------------------`);
	}
});

const voiceStateProcessing = new Set();

// Member cooldowns survive grouping. Discord reports a dropped-and-restored
// connection as a fresh join, so without this a single person on bad wifi can
// have their name read out six times in ninety seconds — which is how this
// feature gets switched off. See core/voice-announce.js.
const {
	createVoiceGreetingGuard,
	createSpeakerTracker,
	shortSpeakerName,
	cooldownMsFromSeconds,
} = require('../../core/voice-announce.js');
const { createVoiceAnnouncementBatcher, formatTextTts, announcementNames } = require('../../core/voice-announcement-batches.js');
const { waitingRoomTemplate, textTtsTemplate } = require('../../core/voice-qol-settings.js');
const announcementBatches = createVoiceAnnouncementBatcher({
	lookup(guildId) {
		const guild = client.guilds.cache.get(guildId);
		if (!guild) return null;
		const channelId = guild.members.me?.voice?.channelId;
		const channel = guild.channels.cache.get(channelId);
		const connection = getVoiceConnection(guildId);
		const matches = connection && String(connection.joinConfig?.channelId || '') === String(channelId || '')
			&& !['destroyed', 'disconnected'].includes(connection.state?.status);
		return { guild, channel, channelId, connection: matches ? connection : null,
			ready: Boolean(channel && matches && connection.state?.status === 'ready'), serverName: guild.name,
			memberChannelId: userId => guild.members.cache.get(userId)?.voice?.channelId,
			hasVoiceChannel: id => guild.channels.cache.get(id)?.type === 2 };
	},
	enqueue(current, text, speech, entries) {
		const { addToQueue, generateUUID } = require('./audio_queue.js');
		const result = addToQueue(current.guild.id, { uuid: generateUUID(), name: text,
			...speech, guild: current.guild, sender: client.user,
			voice_channel: current.channel, connection: current.connection });
		if (!result.success) {
			BotLogs('Tts', `VC announcement not queued: ${result.reason} (${current.guild.name})`);
			return;
		}
		BotLogs('Tts', `VC announcement (${entries.length} members): "${text}" (${current.guild.name})`);
		for (const entry of entries) {
			database.logAuditEvent(current.guild.id, 'VOICE_TTS', entry.userId, entry.names.tag,
				stamp(`VC announcement queued: "${text}"`), current.guild.name).catch(() => undefined);
		}
	},
	onError: error => BotLogs('Tts', `VC announcement batch failed: ${error.message}`),
});
const voiceGreetingGuard = createVoiceGreetingGuard();
client.on(Events.GuildDelete, guild => announcementBatches.forget(guild.id));

// Who spoke last in each guild, so a run of messages from one person is read as
// one person talking rather than as their name six times. This is the thing
// that lets a name be long: an organisation wants "CEO คุณสมชาย" announced when
// he arrives, and nobody wants it in front of every line he types.
const speakerTracker = createSpeakerTracker();

/**
 * Settings arrive from a database row, so they may be a string, a blank, or
 * nothing at all. Lives at module scope because both the voice handler and the
 * message handler read guild settings, and a copy inside one of them is a
 * ReferenceError waiting for the other.
 */
function toBool(val, defaultVal = true) {
	if (val === undefined || val === null) return defaultVal;
	if (val === false || val === 'false' || val === 0 || val === '0') return false;
	if (val === true || val === 'true' || val === 1 || val === '1') return true;
	return Boolean(val);
}

/** What the audio queue already defaults to when nothing is passed. */
const DEFAULT_TTS_VOLUME = 0.5;

/**
 * Loudness for one clip, as a fraction. A server sets this because Megu talking
 * over a match is the complaint that gets the bot muted, and the queue's own default
 * is a guess that suits nobody in particular.
 *
 * Clamped rather than trusted: `setVolume` above 1 clips the audio and a
 * negative one is silence nobody asked for, and this value comes from a text
 * field a human typed into.
 */
function ttsVolume(value) {
	if (value === undefined || value === null || value === '') return DEFAULT_TTS_VOLUME;
	const volume = Number(value);
	if (!Number.isFinite(volume)) return DEFAULT_TTS_VOLUME;
	return Math.min(Math.max(volume, 0), 2);
}

async function getUserNick(guildId, userId) {
	return await database.getUserNick(guildId, userId);
}

client.on(Events.VoiceStateUpdate, async (oldState, newState) => {
	const guild = newState.guild || oldState.guild;
	const botMember = guild.members.me;
	if (newState.member.id === client.user.id && oldState.channelId && oldState.channelId !== newState.channelId) {
		announcementBatches.cancel(guild.id);
		const { audioQueueManager } = require('./audio_queue.js');
		const ownedChannelId = audioQueueManager.getQueue(guild.id)[0]?.voiceChannelId;
		if (ownedChannelId && String(ownedChannelId) !== String(newState.channelId || '')) {
			audioQueueManager.clearQueue(guild.id);
			BotLogs('Audio', `${COLOR.yellow}Audio queue cancelled because the bot was moved away from its owned voice channel.`);
		}
	}

	// Re-arm a room as soon as its last human leaves. Megu may still be present,
	// so collection size alone does not describe whether the room is empty.
	if (oldState.channelId && oldState.channel
		&& !oldState.channel.members.some(member => member.id !== client.user.id)) {
		voiceGreetingGuard.reset(guild.id, oldState.channelId);
	}

	let totalHumanVoiceMembers = 0;
	guild.channels.cache.filter(c => c.type === 2).forEach(vc => {
		totalHumanVoiceMembers += vc.members.filter(member => member.id !== client.user.id).size;
	});

	if (totalHumanVoiceMembers === 0) {
		const { clearQueue } = require('./audio_queue.js');
		clearQueue(guild.id, guild.name);

		// Everybody has gone. Whoever turns up next is starting a new session
		// and should be greeted, however recently they were last announced —
		// and whoever types first is introducing themselves to a new room.
		announcementBatches.forget(guild.id);
		speakerTracker.forget(guild.id);
		voiceGreetingGuard.reset(guild.id);

		const connection = getVoiceConnection(guild.id);
		if (connection) {
			connection.destroy();
		}
	}

	if (newState.member.id === client.user.id && newState.channelId && oldState.channelId !== newState.channelId) {
		const greetOnJoin = toBool(await database.getGuildVar(guild.id, 'tts_join_greeting_enabled'), false);
		const isFirstJoinThisSession = voiceGreetingGuard.claim({ guildId: guild.id, channelId: newState.channelId });

		if (greetOnJoin && isFirstJoinThisSession) {
			BotLogs('Bot', `${COLOR.blue}Greeting voice channel -> ${COLOR.white}${newState.channel.name} ${COLOR.gray}(${guild.name})`);

			const { addToQueue, generateUUID } = require('./audio_queue.js');
			const greetingTemplate = (await database.getGuildVar(guild.id, 'tts_join_greeting_text')) || 'สวัสดีชาวโลก';
			const greetingText = greetingTemplate
				.replace(/{server}/gi, guild.name)
				.replace(/{channel}/gi, newState.channel.name);
			const greetingEngine = (await database.getGuildVar(guild.id, 'tts_engine')) || 'EDGE_TTS';
			const queue_constructor = {
				uuid: generateUUID(),
				name: greetingText,
				lang: (await database.getGuildVar(guild.id, 'tts_lang')) || 'th',
				type: greetingEngine === 'GOOGLE_TTS' ? 'GOOGLE_TTS' : 'TTS',
				guild: guild,
				voice: (await database.getGuildVar(guild.id, 'tts_voice')) || 'th-TH-NiwatNeural',
				volume: ttsVolume(await database.getGuildVar(guild.id, 'tts_volume')),
				sender: client.user,
				voice_channel: newState.channel,
				connection: getOrCreateConnection(guild, newState.channel),
			};
			addToQueue(guild.id, queue_constructor);
		}
	}

	const waitingRoomId = await database.getGuildVar(guild.id, 'tts_waiting_room_channel_id');
	const isWaitingEntry = Boolean(waitingRoomId && guild.channels.cache.get(waitingRoomId)?.type === 2
		&& oldState.channelId !== waitingRoomId && newState.channelId === waitingRoomId
		&& !newState.member.user?.bot && newState.member.id !== client.user.id);

	if (!botMember || !botMember.voice || !botMember.voice.channel) {
		if (newState.channelId && newState.channelId !== waitingRoomId && newState.member.id !== client.user.id) {
			void autoJoinActiveVC(guild);
		}
		return;
	}

	const currentChannel = botMember.voice.channel;
	// Capture identifiers before awaits; later admission/flush rejects stale work.
	const announcementDestination = announcementBatches.capture(guild.id, currentChannel.id);

	const afkBringbackEnabled = toBool(await database.getGuildVar(guild.id, 'tts_afk_bringback_enabled'));
	if (afkBringbackEnabled && newState.channelId === guild.afkChannelId && oldState.channelId === currentChannel.id && newState.member.id !== botMember.id) {
		newState.member.voice.setChannel(oldState.channel).catch(() => undefined);
		BotLogs('Bot', `${COLOR.blue}AFK Bringback: Moved ${COLOR.white}${newState.member.user.username}${COLOR.blue} from AFK -> ${COLOR.white}${oldState.channel.name} ${COLOR.gray}(${guild.name})`);
		database.logAuditEvent(
			guild.id,
			'VOICE_TTS',
			newState.member.id,
			newState.member.user.username,
			stamp(`AFK Bringback: Moved ${newState.member.user.username} from AFK to <#${oldState.channel.id}>`),
			guild.name
		).catch(() => undefined);
		return;
	}

	if (!isWaitingEntry && currentChannel.members.size === 1 && currentChannel.members.has(botMember.id)) {
		if (!voiceStateProcessing.has(guild.id)) {
			const connection = getVoiceConnection(guild.id);
			if (connection) {
				connection.destroy();
			}
			else {
				botMember.voice.setChannel(null).catch(() => undefined);
			}

			const { clearQueue } = require('./audio_queue.js');
			clearQueue(guild.id, guild.name);

			voiceStateProcessing.add(guild.id);

			setTimeout(() => {
				void autoJoinActiveVC(guild).finally(() => voiceStateProcessing.delete(guild.id));
			}, 500);
		}
	}

	const ttsEngine = (await database.getGuildVar(guild.id, 'tts_engine')) || 'EDGE_TTS';
	const ttsVoice = (await database.getGuildVar(guild.id, 'tts_voice')) || 'th-TH-NiwatNeural';
	const ttsLang = (await database.getGuildVar(guild.id, 'tts_lang')) || 'th';
	const speechType = ttsEngine === 'GOOGLE_TTS' ? 'GOOGLE_TTS' : 'TTS';

	const vcWelcomeEnabled = toBool(await database.getGuildVar(guild.id, 'tts_vc_welcome_enabled'));
	const vcWelcomeTemplate = (await database.getGuildVar(guild.id, 'tts_vc_welcome_template')) || '{username} เข้าดิสมา';

	// Whether this event is a candidate at all — cheap, and computed from
	// settings already read. The four announce limits are only fetched when one
	// of these holds, so an ordinary mute or deafen costs no extra queries.
	const isJoinEvent = !isWaitingEntry && vcWelcomeEnabled
		&& newState.channelId === currentChannel.id
		&& oldState.channelId !== currentChannel.id
		&& oldState.channelId !== guild.afkChannelId
		&& newState.id !== client.user.id;

	const vcLeaveEnabled = toBool(await database.getGuildVar(guild.id, 'tts_vc_leave_enabled'));
	const isLeaveEvent = vcLeaveEnabled
		&& oldState.channelId === currentChannel.id
		&& newState.channelId !== currentChannel.id
		&& oldState.id !== client.user.id;

	let announceLimits = {};
	let quietTemplate = 'คนเข้าออกเยอะ ขอเงียบแป๊บนึงนะ';
	let announceVolume;
	let batchWindowMs;
	if (isJoinEvent || isLeaveEvent || isWaitingEntry) {
		batchWindowMs = await database.getGuildVar(guild.id, 'tts_vc_batch_window_ms');
		announceVolume = ttsVolume(await database.getGuildVar(guild.id, 'tts_volume'));
		announceLimits = {
			// Shared by the greeting and the goodbye: one person reconnecting
			// should go quiet in both directions, not just one.
			cooldownMs: cooldownMsFromSeconds(await database.getGuildVar(guild.id, 'tts_vc_announce_cooldown_sec')),
			floodCount: await database.getGuildVar(guild.id, 'tts_vc_announce_flood_count'),
			floodWindowMs: cooldownMsFromSeconds(await database.getGuildVar(guild.id, 'tts_vc_announce_flood_window_sec')),
			quietMs: cooldownMsFromSeconds(await database.getGuildVar(guild.id, 'tts_vc_announce_quiet_sec')),
		};
		quietTemplate = (await database.getGuildVar(guild.id, 'tts_vc_announce_quiet_template')) || quietTemplate;
	}

	// Consent is checked before collecting a name. Cooldown/flood claims happen
	// at flush, so a burst counts clips rather than discarding individual people.
	async function collectAnnouncement(event, state, template) {
		if (!announcementDestination || await database.getAnnounceOptOut(guild.id, state.id)) return;
		const member = state.member || newState.member || (await discordCall('fetching a voice member', () => guild.members.fetch(state.id), null));
		if (!member) return;
		const dbNick = await getUserNick(guild.id, member.id);
		announcementBatches.add({ destination: announcementDestination, event, userId: member.id,
			names: announcementNames(member, dbNick),
			template, speech: { type: speechType, voice: ttsVoice, lang: ttsLang, volume: announceVolume },
			limits: event === 'waiting' ? { ...announceLimits, cooldownMs: 0 } : announceLimits, quietTemplate,
			windowMs: batchWindowMs, sourceChannelId: event === 'waiting' ? waitingRoomId : undefined });
	}

	if (isWaitingEntry && getVoiceConnection(guild.id)?.state?.status === 'ready') {
		await collectAnnouncement('waiting', newState, waitingRoomTemplate(
			await database.getGuildVar(guild.id, 'tts_waiting_room_template'), ttsLang));
	}
	if (isJoinEvent) await collectAnnouncement('join', newState, vcWelcomeTemplate);
	const vcLeaveTemplate = (await database.getGuildVar(guild.id, 'tts_vc_leave_template')) || '{username} ออกจากดิสแล้ว';
	if (isLeaveEvent) await collectAnnouncement('leave', oldState, vcLeaveTemplate);

	if (newState.streaming && !oldState.streaming && newState.channelId === currentChannel.id && newState.member.id !== client.user.id) {
		const nick = await getUserNick(guild.id, newState.member.id);
		const { addToQueue, generateUUID } = require('./audio_queue.js');
		const queue_constructor = {
			uuid: generateUUID(),
			name: `${nick}ได้ทำการแชร์จอ`,
			lang: 'th',
			type: 'GOOGLE_TTS',
			guild: guild,
			voice: 'th-TH-PremwadeeNeural',
			sender: client.user,
			voice_channel: currentChannel,
			connection: getOrCreateConnection(guild, currentChannel),
		};
		BotLogs(guild.name, `${COLOR.blue}User ${COLOR.gray}[${COLOR.white}${newState.member.user.tag}${COLOR.gray}] ${COLOR.blue}started sharing screen in VC ${COLOR.gray}[${COLOR.white}${currentChannel.name}${COLOR.gray}]`);
		addToQueue(guild.id, queue_constructor);
	}
});

function formatAbbreviation(value) {
	if (typeof value !== 'number' || isNaN(value)) return null;

	const absVal = Math.abs(value);
	if (absVal >= 1000000000000) {
		return (value / 1000000000000).toFixed(2).replace(/\.00$/, '') + 't';
	}
	if (absVal >= 1000000000) {
		return (value / 1000000000).toFixed(2).replace(/\.00$/, '') + 'b';
	}
	if (absVal >= 1000000) {
		return (value / 1000000).toFixed(2).replace(/\.00$/, '') + 'm';
	}
	if (absVal >= 1000) {
		return (value / 1000).toFixed(2).replace(/\.00$/, '') + 'k';
	}
	return null;
}

const spamTracker = new Map();

async function processAutoMod(message) {
	if (!message.guild || message.author.bot || !message.member) return false;

	if (
		message.member.permissions.has(PermissionFlagsBits.Administrator) ||
		message.member.permissions.has(PermissionFlagsBits.ManageGuild) ||
		message.member.permissions.has(PermissionFlagsBits.ManageMessages) ||
		message.author.id === message.guild.ownerId
	) {
		return false;
	}

	const automod = client.automodConfigs?.get(message.guild.id);
	if (!automod) return false;

	let violationReason = null;

	if (automod.antiinvite_enabled) {
		const inviteRegex = /(https?:\/\/)?(www\.)?(discord\.(gg|io|me|li)|discord(app)?\.com\/invite)\/[a-zA-Z0-9]+/i;
		if (inviteRegex.test(message.content)) {
			violationReason = 'Posting Discord invite links';
		}
	}

	if (!violationReason && automod.badwords_enabled && Array.isArray(automod.badwords_list) && automod.badwords_list.length > 0) {
		const contentLower = message.content.toLowerCase();
		for (const word of automod.badwords_list) {
			const cleanWord = word.trim().toLowerCase();
			if (cleanWord && contentLower.includes(cleanWord)) {
				violationReason = `Using prohibited keyword: "${cleanWord}"`;
				break;
			}
		}
	}

	if (!violationReason && automod.mention_spam_enabled) {
		const mentionCount = message.mentions.users.size + message.mentions.roles.size;
		if (mentionCount >= 5) {
			violationReason = `Excessive mentions (${mentionCount} mentions)`;
		}
	}

	if (!violationReason && automod.antispam_enabled) {
		const key = `${message.guild.id}:${message.author.id}`;
		const now = Date.now();
		let timestamps = spamTracker.get(key) || [];
		timestamps = timestamps.filter(t => now - t < 3000);
		timestamps.push(now);
		spamTracker.set(key, timestamps);

		if (timestamps.length >= 5) {
			violationReason = 'Rapid message spamming';
			spamTracker.delete(key);
		}
	}

	if (!violationReason) return false;

	try {
		await message.delete().catch(() => undefined);

		const penalty = automod.action || 'delete';
		let penaltyText = 'Message deleted.';

		if (penalty === 'timeout_1m') {
			await message.member.timeout(60 * 1000, `Auto-Mod: ${violationReason}`).catch(() => undefined);
			penaltyText = 'Message deleted & muted for 1 minute.';
		}
		else if (penalty === 'kick') {
			await message.member.kick(`Auto-Mod: ${violationReason}`).catch(() => undefined);
			penaltyText = 'Message deleted & member kicked.';
		}

		BotLogs(message.guild.name, `${COLOR.red}Auto-Mod Action: ${message.author.tag} [${violationReason}] -> ${penaltyText}`);

		database.logAuditEvent(
			message.guild.id,
			'AUTOMOD',
			message.author.id,
			message.author.tag || message.author.username,
			`${violationReason} (${penaltyText})`,
			message.guild.name
		).catch(() => undefined);

		const warnMsg = await message.channel.send({
			content: `⚠️ **Auto-Moderation Warning:** <@${message.author.id}> — ${violationReason}. (${penaltyText})`,
		}).catch(() => undefined);

		if (warnMsg) {
			setTimeout(() => warnMsg.delete().catch(() => undefined), 6000);
		}

		return true;
	}
	catch (error) {
		BotLogs(message.guild.name, `${COLOR.red}Error executing Auto-Mod penalty: ${error.toString()}`);
		return true;
	}
}

client.on(Events.MessageCreate, async (message) => {
	if (!message.guild || message.author.bot || message.webhookId) return;

	const honeypotChannelId = client.honeypots?.get(message.guild.id);
	const isHoneypotChannel = honeypotChannelId && message.channel.id === honeypotChannelId;

	if (isHoneypotChannel) {
		if (
			message.member.permissions.has(PermissionFlagsBits.Administrator) ||
			message.member.permissions.has(PermissionFlagsBits.ManageGuild) ||
			message.member.permissions.has(PermissionFlagsBits.BanMembers) ||
			message.author.id === message.guild.ownerId
		) {
			return;
		}

		try {
			await message.delete().catch(() => undefined);

			await message.member.ban({
				reason: 'Triggered Honeypot Trap (Sending message in decoy channel)',
				deleteMessageSeconds: 7 * 24 * 60 * 60,
			});

			BotLogs(message.guild.name, `${COLOR.red}Honeypot Triggered! Banned user: ${COLOR.white}${message.author.tag} (${message.author.id})${COLOR.reset}`);

			database.logAuditEvent(
				message.guild.id,
				'HONEYPOT',
				message.author.id,
				message.author.tag || message.author.username,
				`Banned for sending message in decoy channel <#${message.channel.id}>`,
				message.guild.name
			).catch(() => undefined);

			if (message.guild.systemChannel) {
				await message.guild.systemChannel.send({
					content: `🚨 **Honeypot Triggered!** Banned user **${message.author.tag}** (\`${message.author.id}\`) for sending a message in the decoy channel <#${message.channel.id}>.`,
				}).catch(() => undefined);
			}
		}
		catch (error) {
			BotLogs(message.guild.name, `${COLOR.red}Failed to execute honeypot action on ${message.author.tag}: ${error.toString()}`);
		}
		return;
	}

	if (await processAutoMod(message)) return;

	// "จ่าย ต.ค. 2569" with a slip, in a bill's own private thread. Every
	// other message passes straight through after two cheap checks.
	try {
		if (await handleThreadPayment(message, { discordCall })) return;
	}
	catch (error) {
		BotLogs('Megu', `${COLOR.red}Thread payment failed: ${error.message}`);
	}

	const ttsChannelId = client.ttsChannels?.get(message.guild.id);
	if (ttsChannelId && message.channel.id === ttsChannelId) {
		const session = getActiveVoiceSession(message.guild);
		const voiceChannel = session?.channel;
		if (!voiceChannel) {
			await message.react('🔇').catch(() => undefined);
			return;
		}

		const botMember = message.guild.members.me;
		const permissions = voiceChannel.permissionsFor(botMember);
		if (!permissions || !permissions.has(PermissionFlagsBits.Connect) || !permissions.has(PermissionFlagsBits.Speak)) {
			await message.react('❌').catch(() => undefined);
			return;
		}

		const connection = session.connection;
		if (!connection) {
			await message.react('❌').catch(() => undefined);
			return;
		}

		const ttsEngine = (await database.getGuildVar(message.guild.id, 'tts_engine')) || 'EDGE_TTS';
		const ttsLang = (await database.getGuildVar(message.guild.id, 'tts_lang')) || 'th';
		const ttsVoice = (await database.getGuildVar(message.guild.id, 'tts_voice')) || 'th-TH-NiwatNeural';
		const ttsIgnorePrefix = (await database.getGuildVar(message.guild.id, 'tts_ignore_prefix')) !== false;
		const ttsMaxLength = parseInt((await database.getGuildVar(message.guild.id, 'tts_max_length')) || 200, 10);
		const antispamEnabled = (await database.getGuildVar(message.guild.id, 'tts_antispam_enabled')) !== false;
		const antispamMaxMessages = parseInt((await database.getGuildVar(message.guild.id, 'tts_antispam_max_messages')) || 3, 10);
		const antispamCooldownSeconds = parseInt((await database.getGuildVar(message.guild.id, 'tts_antispam_cooldown_seconds')) || 30, 10);

		let cleanText = message.content.trim();
		if (cleanText.length === 0) return;

		if (ttsIgnorePrefix && /^[!./\$-?]/i.test(cleanText)) {
			return;
		}

		if (antispamEnabled) {
			const userKey = `${message.guild.id}_${message.author.id}`;
			const now = Date.now();
			const cooldownMs = antispamCooldownSeconds * 1000;

			let history = userTtsHistoryMap.get(userKey) || [];
			history = history.filter(ts => now - ts < cooldownMs);

			if (history.length >= antispamMaxMessages) {
				BotLogs('Tts', `${COLOR.yellow}TTS anti-spam rate limit triggered for ${message.author.username} in ${message.guild.name}`);
				message.reply(`⚠️ <@${message.author.id}> You are sending TTS messages too quickly! Please wait before sending more.`)
					.then(warnMsg => {
						setTimeout(() => warnMsg.delete().catch(() => undefined), 5000);
					})
					.catch(() => undefined);
				return;
			}

			history.push(now);
			userTtsHistoryMap.set(userKey, history);
		}

		// Clean mentions, URLs, custom emojis, and SSML XML tags so numbers and text parse cleanly
		cleanText = cleanText
			.replace(/<@!?(\d+)>/g, (m, uId) => {
				const mem = message.guild?.members.cache.get(uId);
				return mem ? `@${mem.displayName}` : '';
			})
			.replace(/<#(\d+)>/g, (m, cId) => {
				const ch = message.guild?.channels.cache.get(cId);
				return ch ? `#${ch.name}` : '';
			})
			.replace(/<@&(\d+)>/g, (m, rId) => {
				const r = message.guild?.roles.cache.get(rId);
				return r ? `@${r.name}` : '';
			})
			.replace(/<a?:(\w+):\d+>/g, '$1')
			.replace(/https?:\/\/\S+/gi, 'ลิงก์')
			.replace(/[<>]/g, '')
			.trim();

		if (cleanText.length === 0) return;
		if (cleanText.length > ttsMaxLength) {
			cleanText = cleanText.substring(0, ttsMaxLength);
		}

		// Until now a TTS line arrived with no idea who had sent it — you had to
		// look at the channel to find out, which is the one thing somebody
		// listening in a voice channel cannot do.
		//
		// The name goes in front only when the speaker changes, or after enough
		// silence that the last one is no longer obvious. That is what keeps it
		// from becoming the noise it is meant to prevent, and it is also why the
		// name itself does not need a length limit — see core/voice-announce.js.
		let spokenText = cleanText;
		const channelTemplate = await database.getGuildVar(message.guild.id, 'tts_channel_template');
		const speakerNamesEnabled = toBool(await database.getGuildVar(message.guild.id, 'tts_speaker_names_enabled'), true);
		if (channelTemplate) {
			const names = announcementNames({ ...message.member, user: message.member?.user || message.author },
				await getUserNick(message.guild.id, message.author.id));
			// Substitute once after message cleanup. Values containing tokens are
			// literal text, never another template or provider markup.
			spokenText = formatTextTts(textTtsTemplate(channelTemplate), names,
				message.guild.name, cleanText, ttsMaxLength);
		}
		else if (speakerNamesEnabled) {
			// The name is resolved *before* asking whether to say it. shouldName()
			// records this speaker as a side effect, so calling it first and then
			// finding there is no name to say would consume the attribution and
			// leave the next message — the first one actually spoken — unnamed.
			const dbNick = await getUserNick(message.guild.id, message.author.id);
			const customNick = (dbNick && dbNick !== 'ใครไม่รู้') ? dbNick : null;
			const fullName = customNick || message.member?.displayName || message.author.username;
			const shortName = shortSpeakerName(fullName);

			const named = shortName && speakerTracker.shouldName({
				guildId: message.guild.id,
				userId: message.author.id,
				regroupMs: cooldownMsFromSeconds(await database.getGuildVar(message.guild.id, 'tts_speaker_regroup_sec')),
			});

			if (named) {
				const template = (await database.getGuildVar(message.guild.id, 'tts_speaker_template')) || '{name} บอกว่า {text}';
				spokenText = template
					.replace(/{name}/gi, shortName)
					.replace(/{text}/gi, cleanText);
				// tts_max_length bounds the clip, and the name is part of the
				// clip. Truncating the message and then prefixing a name put the
				// result back over the limit the guild had set.
				if (spokenText.length > ttsMaxLength) {
					spokenText = spokenText.substring(0, ttsMaxLength);
				}
			}
		}

		const { addToQueue, generateUUID } = require('./audio_queue.js');
		const type = ttsEngine === 'GOOGLE_TTS' ? 'GOOGLE_TTS' : 'TTS';

		const entry = {
			uuid: generateUUID(),
			name: spokenText,
			lang: ttsLang,
			voice: ttsVoice,
			volume: ttsVolume(await database.getGuildVar(message.guild.id, 'tts_volume')),
			type: type,
			guild: message.guild,
			sender: message.author,
			voice_channel: voiceChannel,
			connection: connection,
		};

		if (!isSameVoiceSession(session, getActiveVoiceSession(message.guild))) return;
		const result = addToQueue(message.guild.id, entry);
		if (!result.success) {
			await message.react('❌').catch(() => undefined);
		}
		return;
	}

	const input = message.content.trim();

	const currencyRegex = /^(\d+(?:\.\d+)?)\s*([a-zA-Z]{3})(?:\s+(?:to\s+)?([a-zA-Z]{3}))?\s*=$/;
	const currencyMatch = input.match(currencyRegex);
	if (currencyMatch) {
		const amount = parseFloat(currencyMatch[1]);
		const fromCurrency = currencyMatch[2].toUpperCase();
		let toCurrency = currencyMatch[3] ? currencyMatch[3].toUpperCase() : null;

		if (!toCurrency) {
			toCurrency = fromCurrency === 'THB' ? 'USD' : 'THB';
		}

		try {
			const response = await fetch(`https://open.er-api.com/v6/latest/${fromCurrency}`);
			if (!response.ok) throw new Error('API response not OK');

			const data = await response.json();
			if (data.result === 'success' && data.rates && data.rates[toCurrency]) {
				const rate = data.rates[toCurrency];
				const converted = (amount * rate).toFixed(2);

				const formattedAmount = amount.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
				const formattedConverted = parseFloat(converted).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

				await message.reply(`💱 **Currency Conversion:**\n\`${formattedAmount} ${fromCurrency}\` = \`${formattedConverted} ${toCurrency}\` (Rate: \`${rate.toFixed(4)}\`)`);
			}
		}
		catch (error) {
			BotLogs(message.guild.name, `Currency conversion error: ${error.toString()}`);
		}
		return;
	}

	if (input.endsWith('=')) {
		const expression = input.slice(0, -1).trim();
		if (expression) {
			let cleanExpr = expression.replace(/\^/g, '**');

			cleanExpr = cleanExpr.replace(/(\d+(?:\.\d+)?)\s*([kmbt])/gi, (match, num, unit) => {
				const val = parseFloat(num);
				const u = unit.toLowerCase();
				switch (u) {
					case 'k': return (val * 1000).toString();
					case 'm': return (val * 1000000).toString();
					case 'b': return (val * 1000000000).toString();
					case 't': return (val * 1000000000000).toString();
					default: return match;
				}
			});

			const mathRegex = new RegExp('^[0-9+\\-*/%().\\s]+$');
			if (mathRegex.test(cleanExpr) && /[0-9]/.test(cleanExpr)) {
				try {
					const result = Function('return (' + cleanExpr + ')')();
					if (result !== undefined && !isNaN(result)) {
						const abbrev = formatAbbreviation(result);
						const formattedFull = result.toLocaleString('en-US', { maximumFractionDigits: 4 });
						const replyText = abbrev
							? `🧮 **Result:** \`${formattedFull}\` (\`${abbrev}\`)`
							: `🧮 **Result:** \`${formattedFull}\``;
						await message.reply(replyText);
					}
				}
				catch {
					// Ignore
				}
			}
		}
	}
});

setInterval(() => {
	try {
		const readyTimestamp = client.customReadyTimestamp || (client.readyTimestamp !== null ? client.readyTimestamp : (Date.now() - Math.floor(process.uptime() * 1000)));
		const uptimeMs = Date.now() - readyTimestamp;

		let version = 'unknown';
		try {
			const config = JSON.parse(fs.readFileSync('./config.json', 'utf8'));
			version = config.version || 'unknown';
		}
		catch {
			// Ignore
		}

		const memory = process.memoryUsage();
		const formatMemory = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

		const stats = {
			status: client.isReady() ? 'online' : 'offline',
			uptime: uptimeMs,
			readyTimestamp: readyTimestamp,
			ping: client.ws.ping !== null ? client.ws.ping : 0,
			version: version,
			timestamp: Date.now(),
			memory: {
				rss: formatMemory(memory.rss),
				heapUsed: formatMemory(memory.heapUsed),
				heapTotal: formatMemory(memory.heapTotal),
			},
		};

		fs.writeFileSync('./bot-stats.json', JSON.stringify(stats, null, 2), 'utf8');
	}
	catch (error) {
		BotLogs('SYSTEM', `Error writing bot-stats.json: ${error.toString()}`);
	}
}, 3000);

client.on(Events.GuildMemberAdd, async (member) => {
	const guildId = member.guild.id;
	const isBot = member.user.bot;

	try {
		let roleIdsToAssign = [];
		// Read one snapshot: separately cached fields can combine an old dormant
		// fallback with a newly cleared list even after an atomic settings save.
		const automaticRoles = await database.getAllGuildVars(guildId);
		if (isBot) {
			const botRoles = automaticRoles.bot_autorole_ids;
			if (Array.isArray(botRoles)) roleIdsToAssign = botRoles;
		}
		else {
			const humanRoles = automaticRoles.autorole_ids;
			const legacyRole = automaticRoles.autorole_id;
			if (Array.isArray(humanRoles) && humanRoles.length > 0) {
				roleIdsToAssign = humanRoles;
			}
			else if (legacyRole) {
				roleIdsToAssign = [legacyRole];
			}
		}

		if (roleIdsToAssign.length > 0) {
			const botMember = member.guild.members.me;
			const validRoles = [];

			for (const rId of roleIdsToAssign) {
				const role = member.guild.roles.cache.get(rId);
				if (role && botMember && botMember.permissions.has(PermissionFlagsBits.ManageRoles) && botMember.roles.highest.position > role.position) {
					validRoles.push(role);
				}
			}

			if (validRoles.length > 0) {
				await member.roles.add(validRoles);
				const roleNames = validRoles.map(r => r.name).join(', ');
				BotLogs(member.guild.name, `${COLOR.green}Auto-role assigned (${isBot ? 'Bot' : 'Human'}): added [${COLOR.white}${roleNames}${COLOR.green}] to ${COLOR.white}${member.user.tag}`);

				database.logAuditEvent(
					guildId,
					'AUTOROLE',
					member.id,
					member.user.tag || member.user.username,
					`Assigned ${validRoles.length} auto-role(s) to ${isBot ? 'Bot' : 'Human'}: ${roleNames}`,
					member.guild.name
				).catch(() => undefined);
			}
		}
	}
	catch (error) {
		BotLogs(member.guild.name, `${COLOR.red}Error executing auto-role for ${member.user.tag}: ${error.toString()}`);
	}

	try {
		const welcomeChannelId = await database.getGuildVar(guildId, 'welcome_channel_id');
		const welcomeMode = (await database.getGuildVar(guildId, 'welcome_mode')) || 'text';
		const rawWelcomeEmbed = await database.getGuildVar(guildId, 'welcome_embed');
		const template = await database.getGuildVar(guildId, 'welcome_message_template');

		if (welcomeChannelId) {
			const channel = member.guild.channels.cache.get(welcomeChannelId);
			if (channel && channel.isTextBased()) {
				if (welcomeMode === 'embed' && rawWelcomeEmbed) {
					try {
						const embedConfig = typeof rawWelcomeEmbed === 'string' ? JSON.parse(rawWelcomeEmbed) : rawWelcomeEmbed;
						const embed = buildWelcomeLeaveEmbed(embedConfig, member, member.guild);
						if (embed) {
							await channel.send({ embeds: [embed] });
							BotLogs(member.guild.name, `${COLOR.green}Welcome embed sent to channel ${COLOR.white}#${channel.name}${COLOR.green} for user ${COLOR.white}${member.user ? member.user.tag : member.id}`);
						}
					} catch (e) {
						BotLogs(member.guild.name, `${COLOR.red}Error parsing welcome embed config: ${e.message}`);
					}
				} else if (template) {
					const formattedMessage = renderMemberTemplate(template, member, member.guild);
					await channel.send(formattedMessage);
					BotLogs(member.guild.name, `${COLOR.green}Welcome message sent to channel ${COLOR.white}#${channel.name}${COLOR.green} for user ${COLOR.white}${member.user ? member.user.tag : member.id}`);
				}
			}
		}
	}
	catch (error) {
		BotLogs(member.guild.name, `${COLOR.red}Error executing welcome message for ${member.user ? member.user.tag : member.id}: ${error.toString()}`);
	}
});

function renderMemberTemplate(str, member, guild) {
	if (!str || typeof str !== 'string') return '';
	const user = member?.user || {};
	const username = user.username || member?.id || 'Unknown';
	const displayName = member?.displayName || user.globalName || user.username || username;
	const nickname = member?.nickname || displayName;
	const avatarUrl = (typeof user.displayAvatarURL === 'function' ? user.displayAvatarURL({ size: 256 }) : '') || '';

	return str
		.replace(/\{member\}/g, `<@${member.id}>`)
		.replace(/\{user\}/g, `<@${member.id}>`)
		.replace(/\{username\}/g, username)
		.replace(/\{displayname\}/g, displayName)
		.replace(/\{displayName\}/g, displayName)
		.replace(/\{nickname\}/g, nickname)
		.replace(/\{server\}/g, guild?.name || '')
		.replace(/\{servername\}/g, guild?.name || '')
		.replace(/\{membercount\}/g, String(guild?.memberCount || ''))
		.replace(/\{avatar\}/g, avatarUrl)
		.replace(/\{avatarUrl\}/g, avatarUrl);
}

function buildWelcomeLeaveEmbed(embedConfig, member, guild) {
	if (!embedConfig || typeof embedConfig !== 'object') return null;
	const embed = new EmbedBuilder();
	let hasContent = false;

	if (embedConfig.title) {
		embed.setTitle(renderMemberTemplate(embedConfig.title, member, guild));
		hasContent = true;
	}
	if (embedConfig.titleUrl || embedConfig.url) {
		embed.setURL(renderMemberTemplate(embedConfig.titleUrl || embedConfig.url, member, guild));
	}
	if (embedConfig.description) {
		embed.setDescription(renderMemberTemplate(embedConfig.description, member, guild));
		hasContent = true;
	}
	if (embedConfig.color) {
		embed.setColor(embedConfig.color);
	}
	if (embedConfig.thumbnailUrl) {
		const thumb = renderMemberTemplate(embedConfig.thumbnailUrl, member, guild);
		if (thumb.startsWith('http://') || thumb.startsWith('https://')) {
			embed.setThumbnail(thumb);
			hasContent = true;
		}
	}
	if (embedConfig.imageUrl) {
		const img = renderMemberTemplate(embedConfig.imageUrl, member, guild);
		if (img.startsWith('http://') || img.startsWith('https://')) {
			embed.setImage(img);
			hasContent = true;
		}
	}
	if (embedConfig.authorName) {
		embed.setAuthor({
			name: renderMemberTemplate(embedConfig.authorName, member, guild),
			iconURL: embedConfig.authorIconUrl ? renderMemberTemplate(embedConfig.authorIconUrl, member, guild) : undefined,
			url: embedConfig.authorUrl ? renderMemberTemplate(embedConfig.authorUrl, member, guild) : undefined,
		});
		hasContent = true;
	}
	if (embedConfig.footerText) {
		embed.setFooter({
			text: renderMemberTemplate(embedConfig.footerText, member, guild),
			iconURL: embedConfig.footerIconUrl ? renderMemberTemplate(embedConfig.footerIconUrl, member, guild) : undefined,
		});
		hasContent = true;
	}
	if (embedConfig.includeTimestamp || embedConfig.timestamp) {
		embed.setTimestamp();
	}
	if (Array.isArray(embedConfig.fields) && embedConfig.fields.length > 0) {
		const fields = embedConfig.fields
			.filter(f => f && (f.name || f.value))
			.map(f => ({
				name: renderMemberTemplate(f.name || '\u200b', member, guild),
				value: renderMemberTemplate(f.value || '\u200b', member, guild),
				inline: !!f.inline,
			}));
		if (fields.length > 0) {
			embed.addFields(fields);
			hasContent = true;
		}
	}

	return hasContent ? embed : null;
}

client.on(Events.GuildMemberRemove, async (member) => {
	const guildId = member.guild.id;

	try {
		// Check if user was kicked by a moderator (rate-limited and permission-checked)
		const entry = await fetchAuditLogSafe(member.guild, AuditLogEvent.MemberKick, 4000);
		if (entry && entry.targetId === member.id && Date.now() - entry.createdTimestamp < 4000) {
			const actor = entry.executor ? entry.executor.username : 'Moderator';
			const actorId = entry.executor ? entry.executor.id : null;
			const reason = entry.reason ? ` Reason: ${entry.reason}` : '';
			await database.logAuditEvent(guildId, 'MEMBER_KICK', actorId, actor, `Kicked member @${member.user ? member.user.username : member.id} (${member.id}).${reason}`, member.guild.name);
		} else {
			await database.logAuditEvent(guildId, 'WELCOME_LEAVE', member.id, member.user ? member.user.username : 'User', `Member @${member.user ? member.user.username : member.id} left the server.`, member.guild.name);
		}

		const leaveChannelId = await database.getGuildVar(guildId, 'leave_channel_id');
		const leaveMode = (await database.getGuildVar(guildId, 'leave_mode')) || 'text';
		const rawLeaveEmbed = await database.getGuildVar(guildId, 'leave_embed');
		const template = await database.getGuildVar(guildId, 'leave_message_template');

		if (leaveChannelId) {
			const channel = member.guild.channels.cache.get(leaveChannelId);
			if (channel && channel.isTextBased()) {
				if (leaveMode === 'embed' && rawLeaveEmbed) {
					try {
						const embedConfig = typeof rawLeaveEmbed === 'string' ? JSON.parse(rawLeaveEmbed) : rawLeaveEmbed;
						const embed = buildWelcomeLeaveEmbed(embedConfig, member, member.guild);
						if (embed) {
							await channel.send({ embeds: [embed] });
							BotLogs(member.guild.name, `${COLOR.green}Leave embed sent to channel ${COLOR.white}#${channel.name}${COLOR.green} for user ${COLOR.white}${member.user ? member.user.tag : member.id}`);
						}
					} catch (e) {
						BotLogs(member.guild.name, `${COLOR.red}Error parsing leave embed config: ${e.message}`);
					}
				} else if (template) {
					const formattedMessage = renderMemberTemplate(template, member, member.guild);
					await channel.send(formattedMessage);
					BotLogs(member.guild.name, `${COLOR.green}Leave message sent to channel ${COLOR.white}#${channel.name}${COLOR.green} for user ${COLOR.white}${member.user ? member.user.tag : member.id}`);
				}
			}
		}
	}
	catch (error) {
		BotLogs(member.guild.name, `${COLOR.red}Error executing leave message for ${member.user ? member.user.tag : member.id}: ${error.toString()}`);
	}
});

// =========================================================================
// --- DISCORD NATIVE AUDIT & MODERATION LOGGING SUITE ---
// =========================================================================

const auditLogCooldownMap = new Map();

/**
 * Who did this, asked as rarely as possible and never while we are blocked.
 *
 * Nearly every moderation event wants the same answer, and a busy server fires
 * several of them at once — a ban is a MemberBanAdd and a GuildMemberRemove,
 * a purge is one MessageBulkDelete behind however many MessageDeletes. Asking
 * per event turned one moderator action into a burst on a per-guild bucket.
 *
 * Three things keep that down, in the order that costs least:
 *
 *   1. No ViewAuditLog permission means the request would 403. Do not send it.
 *   2. A 3.5s window per (guild, type) answers the burst from one reply. The
 *      cached entry is only handed back if it is still inside the caller's
 *      `maxAgeMs`, so a stale actor is never attributed to a new event.
 *   3. `discordCall` skips the call outright while blocked and hands failures
 *      to the guard.
 *
 * That last one is why the fetch is not written `.catch(() => null)`. A
 * swallowed failure is a missing guard: it reads as "no audit entry, carry on"
 * and the next event asks again, which is how a block gets extended rather
 * than noticed. Discarding the *result* is fine; discarding the *refusal* is
 * what DISCORD-RATE-LIMITS.md rule 3 is about.
 */
async function fetchAuditLogSafe(guild, type, maxAgeMs = 5000) {
	if (!guild) return null;
	const botMember = guild.members.me;
	if (!botMember || !botMember.permissions.has(PermissionFlagsBits.ViewAuditLog)) {
		return null;
	}
	const key = `${guild.id}:${type}`;
	const now = Date.now();
	const last = auditLogCooldownMap.get(key);
	if (last && (now - last.timestamp < 3500)) {
		return (last.entry && (now - (last.entry.createdTimestamp || last.timestamp) < maxAgeMs)) ? last.entry : null;
	}

	const auditLogs = await guardedAuditLogs(guild, { limit: 1, type });
	const entry = auditLogs?.entries?.first() || null;
	// Only remember a real answer. Caching the null a block produced would keep
	// answering "nobody did this" for 3.5 seconds after the block clears.
	if (auditLogs) auditLogCooldownMap.set(key, { timestamp: now, entry });
	return entry;
}

// 1. Message Deleted
client.on(Events.MessageDelete, async (message) => {
	if (!message.guild || message.author?.id === client.user?.id) return;
	try {
		const guild = message.guild;
		const channelName = message.channel ? `#${message.channel.name}` : 'unknown channel';
		const authorTag = message.author ? (message.author.username || message.author.tag) : 'Unknown User';
		const authorId = message.author ? message.author.id : null;

		let contentSnippet = message.content ? `"${message.content.substring(0, 150)}${message.content.length > 150 ? '...' : ''}"` : '[No text content]';
		if (message.attachments && message.attachments.size > 0) {
			contentSnippet += ` (+${message.attachments.size} attachment${message.attachments.size > 1 ? 's' : ''})`;
		}

		const detailStr = `Message by @${authorTag} deleted in ${channelName}: ${contentSnippet}`;

		await database.logAuditEvent(guild.id, 'MESSAGE_DELETE', authorId, authorTag, detailStr, guild.name);
	} catch (err) {
		BotLogs('SYSTEM', `Audit error on MessageDelete: ${err.message}`);
	}
});

// 2. Message Bulk Purged
client.on(Events.MessageBulkDelete, async (messages, channel) => {
	if (!channel.guild) return;
	try {
		const guild = channel.guild;
		const entry = await fetchAuditLogSafe(guild, AuditLogEvent.MessageBulkDelete, 4000);
		const actor = entry?.executor?.username || 'Moderator';
		const actorId = entry?.executor?.id || null;

		await database.logAuditEvent(
			guild.id,
			'MESSAGE_DELETE',
			actorId,
			actor,
			`Bulk purged ${messages.size} messages in #${channel.name}`,
			guild.name
		);
	} catch (err) {
		BotLogs('SYSTEM', `Audit error on MessageBulkDelete: ${err.message}`);
	}
});

// 3. Invite Created
client.on(Events.InviteCreate, async (invite) => {
	if (!invite.guild) return;
	try {
		const guild = invite.guild;
		const inviterName = invite.inviter ? invite.inviter.username : 'Unknown';
		const inviterId = invite.inviter ? invite.inviter.id : null;
		const channelName = invite.channel ? `#${invite.channel.name}` : 'server';
		const uses = invite.maxUses ? `${invite.maxUses} uses` : 'Unlimited uses';
		const expiry = invite.maxAge ? `${invite.maxAge}s` : 'Never expires';

		await database.logAuditEvent(
			guild.id,
			'INVITE_CREATE',
			inviterId,
			inviterName,
			`Created invite link discord.gg/${invite.code} for ${channelName} (Limit: ${uses}, Expiry: ${expiry})`,
			guild.name
		);
	} catch (err) {
		BotLogs('SYSTEM', `Audit error on InviteCreate: ${err.message}`);
	}
});

// 4. Invite Deleted
client.on(Events.InviteDelete, async (invite) => {
	if (!invite.guild) return;
	try {
		const guild = invite.guild;
		const channelName = invite.channel ? `#${invite.channel.name}` : 'server';

		await database.logAuditEvent(
			guild.id,
			'INVITE_DELETE',
			null,
			'Moderator/System',
			`Invite link discord.gg/${invite.code} expired or was deleted for ${channelName}`,
			guild.name
		);
	} catch (err) {
		BotLogs('SYSTEM', `Audit error on InviteDelete: ${err.message}`);
	}
});

// 5. Member Banned
client.on(Events.GuildBanAdd, async (ban) => {
	try {
		const guild = ban.guild;
		const entry = await fetchAuditLogSafe(guild, AuditLogEvent.MemberBanAdd, 4000);
		const actor = (entry && entry.targetId === ban.user.id && Date.now() - entry.createdTimestamp < 4000)
			? entry.executor?.username || 'Moderator'
			: 'Moderator';
		const actorId = entry?.executor?.id || null;
		const reason = ban.reason || entry?.reason || 'No reason provided';

		await database.logAuditEvent(
			guild.id,
			'MEMBER_BAN',
			actorId,
			actor,
			`Banned user @${ban.user.username} (${ban.user.id}). Reason: ${reason}`,
			guild.name
		);
	} catch (err) {
		BotLogs('SYSTEM', `Audit error on GuildBanAdd: ${err.message}`);
	}
});

// 6. Member Unbanned
client.on(Events.GuildBanRemove, async (ban) => {
	try {
		const guild = ban.guild;
		const entry = await fetchAuditLogSafe(guild, AuditLogEvent.MemberBanRemove, 4000);
		const actor = (entry && entry.targetId === ban.user.id && Date.now() - entry.createdTimestamp < 4000)
			? entry.executor?.username || 'Moderator'
			: 'Moderator';
		const actorId = entry?.executor?.id || null;

		await database.logAuditEvent(
			guild.id,
			'MEMBER_UNBAN',
			actorId,
			actor,
			`Unbanned user @${ban.user.username} (${ban.user.id})`,
			guild.name
		);
	} catch (err) {
		BotLogs('SYSTEM', `Audit error on GuildBanRemove: ${err.message}`);
	}
});

// 7. Member Updated (Timeout, Nickname, Roles)
client.on(Events.GuildMemberUpdate, async (oldMember, newMember) => {
	try {
		const guild = newMember.guild;

		// A. Timeout Added
		if (!oldMember.isCommunicationDisabled() && newMember.isCommunicationDisabled()) {
			const entry = await fetchAuditLogSafe(guild, AuditLogEvent.MemberUpdate, 4000);
			const actor = (entry && entry.targetId === newMember.id && Date.now() - entry.createdTimestamp < 4000)
				? entry.executor?.username || 'Moderator'
				: 'Moderator';
			const actorId = entry?.executor?.id || null;
			const until = newMember.communicationDisabledUntil ? new Date(newMember.communicationDisabledUntil).toLocaleString() : 'active duration';
			const reason = entry?.reason ? ` (Reason: ${entry.reason})` : '';

			await database.logAuditEvent(
				guild.id,
				'MEMBER_TIMEOUT',
				actorId,
				actor,
				`Timed out user @${newMember.user.username} until ${until}${reason}`,
				guild.name
			);
		}
		// B. Timeout Removed
		else if (oldMember.isCommunicationDisabled() && !newMember.isCommunicationDisabled()) {
			await database.logAuditEvent(
				guild.id,
				'MEMBER_TIMEOUT',
				null,
				'Moderator',
				`Removed timeout restriction for user @${newMember.user.username}`,
				guild.name
			);
		}

		// C. Nickname Changed
		if (oldMember.nickname !== newMember.nickname) {
			const oldNick = oldMember.nickname || oldMember.user.displayName || oldMember.user.username;
			const newNick = newMember.nickname || newMember.user.displayName || newMember.user.username;

			await database.logAuditEvent(
				guild.id,
				'MEMBER_UPDATE',
				newMember.id,
				newMember.user.username,
				`Nickname changed from "${oldNick}" to "${newNick}"`,
				guild.name
			);
		}

		// D. Native Discord Role Assignment / Removal
		const addedRoles = newMember.roles.cache.filter(r => !oldMember.roles.cache.has(r.id) && r.id !== guild.id);
		const removedRoles = oldMember.roles.cache.filter(r => !newMember.roles.cache.has(r.id) && r.id !== guild.id);

		if (addedRoles.size > 0 || removedRoles.size > 0) {
			const diffParts = [];
			if (addedRoles.size > 0) diffParts.push(`+Added: ${addedRoles.map(r => '@' + r.name).join(', ')}`);
			if (removedRoles.size > 0) diffParts.push(`-Removed: ${removedRoles.map(r => '@' + r.name).join(', ')}`);

			const entry = await fetchAuditLogSafe(guild, AuditLogEvent.MemberRoleUpdate, 4000);
			const actor = (entry && entry.targetId === newMember.id && Date.now() - entry.createdTimestamp < 4000)
				? entry.executor?.username || 'Administrator'
				: 'Administrator';
			const actorId = entry?.executor?.id || null;

			await database.logAuditEvent(
				guild.id,
				'ROLE_ASSIGN',
				actorId,
				actor,
				`Roles updated for @${newMember.user.username}: ${diffParts.join(' | ')}`,
				guild.name
			);
		}
	} catch (err) {
		BotLogs('SYSTEM', `Audit error on GuildMemberUpdate: ${err.message}`);
	}
});

// 8. Channel Created
client.on(Events.ChannelCreate, async (channel) => {
	if (!channel.guild) return;
	try {
		const guild = channel.guild;
		const entry = await fetchAuditLogSafe(guild, AuditLogEvent.ChannelCreate, 4000);
		const actor = (entry && entry.targetId === channel.id && Date.now() - entry.createdTimestamp < 4000)
			? entry.executor?.username || 'Administrator'
			: 'Administrator';
		const actorId = entry?.executor?.id || null;
		const channelType = channel.type === 2 ? 'Voice' : channel.type === 4 ? 'Category' : 'Text';

		await database.logAuditEvent(
			guild.id,
			'CHANNEL_CREATE',
			actorId,
			actor,
			`Created ${channelType} channel #${channel.name}`,
			guild.name
		);
	} catch (err) {
		BotLogs('SYSTEM', `Audit error on ChannelCreate: ${err.message}`);
	}
});

// 9. Channel Deleted
client.on(Events.ChannelDelete, async (channel) => {
	if (!channel.guild) return;
	try {
		const guild = channel.guild;
		const entry = await fetchAuditLogSafe(guild, AuditLogEvent.ChannelDelete, 4000);
		const actor = (entry && entry.targetId === channel.id && Date.now() - entry.createdTimestamp < 4000)
			? entry.executor?.username || 'Administrator'
			: 'Administrator';
		const actorId = entry?.executor?.id || null;

		await database.logAuditEvent(
			guild.id,
			'CHANNEL_DELETE',
			actorId,
			actor,
			`Deleted channel #${channel.name}`,
			guild.name
		);
	} catch (err) {
		BotLogs('SYSTEM', `Audit error on ChannelDelete: ${err.message}`);
	}
});

// 10. Channel Updated
client.on(Events.ChannelUpdate, async (oldChannel, newChannel) => {
	if (!newChannel.guild) return;
	try {
		const guild = newChannel.guild;
		const changes = [];
		if (oldChannel.name !== newChannel.name) {
			changes.push(`Name: #${oldChannel.name} → #${newChannel.name}`);
		}
		if (oldChannel.topic !== newChannel.topic) {
			changes.push(`Topic updated`);
		}
		if (oldChannel.nsfw !== newChannel.nsfw) {
			changes.push(`NSFW: ${newChannel.nsfw ? 'Enabled' : 'Disabled'}`);
		}

		if (changes.length > 0) {
			const entry = await fetchAuditLogSafe(guild, AuditLogEvent.ChannelUpdate, 4000);
			const actor = (entry && entry.targetId === newChannel.id && Date.now() - entry.createdTimestamp < 4000)
				? entry.executor?.username || 'Administrator'
				: 'Administrator';
			const actorId = entry?.executor?.id || null;

			await database.logAuditEvent(
				guild.id,
				'CHANNEL_UPDATE',
				actorId,
				actor,
				`Updated channel #${newChannel.name}: ${changes.join(', ')}`,
				guild.name
			);
		}
	} catch (err) {
		BotLogs('SYSTEM', `Audit error on ChannelUpdate: ${err.message}`);
	}
});

// 11. Role Created
client.on(Events.GuildRoleCreate, async (role) => {
	try {
		const guild = role.guild;
		const entry = await fetchAuditLogSafe(guild, AuditLogEvent.RoleCreate, 4000);
		const actor = (entry && entry.targetId === role.id && Date.now() - entry.createdTimestamp < 4000)
			? entry.executor?.username || 'Administrator'
			: 'Administrator';
		const actorId = entry?.executor?.id || null;

		await database.logAuditEvent(
			guild.id,
			'ROLE_CREATE',
			actorId,
			actor,
			`Created role @${role.name}`,
			guild.name
		);
	} catch (err) {
		BotLogs('SYSTEM', `Audit error on GuildRoleCreate: ${err.message}`);
	}
});

// 12. Role Deleted
client.on(Events.GuildRoleDelete, async (role) => {
	try {
		const guild = role.guild;
		const entry = await fetchAuditLogSafe(guild, AuditLogEvent.RoleDelete, 4000);
		const actor = (entry && entry.targetId === role.id && Date.now() - entry.createdTimestamp < 4000)
			? entry.executor?.username || 'Administrator'
			: 'Administrator';
		const actorId = entry?.executor?.id || null;

		await database.logAuditEvent(
			guild.id,
			'ROLE_DELETE',
			actorId,
			actor,
			`Deleted role @${role.name}`,
			guild.name
		);
	} catch (err) {
		BotLogs('SYSTEM', `Audit error on GuildRoleDelete: ${err.message}`);
	}
});

// 13. Role Updated
client.on(Events.GuildRoleUpdate, async (oldRole, newRole) => {
	try {
		const guild = newRole.guild;
		const changes = [];
		if (oldRole.name !== newRole.name) {
			changes.push(`Name: "@${oldRole.name}" → "@${newRole.name}"`);
		}
		if (oldRole.hexColor !== newRole.hexColor) {
			changes.push(`Color: ${oldRole.hexColor} → ${newRole.hexColor}`);
		}
		if (oldRole.hoist !== newRole.hoist) {
			changes.push(`Hoist: ${newRole.hoist ? 'Enabled' : 'Disabled'}`);
		}
		if (oldRole.mentionable !== newRole.mentionable) {
			changes.push(`Mentionable: ${newRole.mentionable ? 'Enabled' : 'Disabled'}`);
		}

		if (changes.length > 0) {
			const entry = await fetchAuditLogSafe(guild, AuditLogEvent.RoleUpdate, 4000);
			const actor = (entry && entry.targetId === newRole.id && Date.now() - entry.createdTimestamp < 4000)
				? entry.executor?.username || 'Administrator'
				: 'Administrator';
			const actorId = entry?.executor?.id || null;

			await database.logAuditEvent(
				guild.id,
				'ROLE_UPDATE',
				actorId,
				actor,
				`Updated role @${newRole.name}: ${changes.join(', ')}`,
				guild.name
			);
		}
	} catch (err) {
		BotLogs('SYSTEM', `Audit error on GuildRoleUpdate: ${err.message}`);
	}
});



client.on(Events.MessageReactionAdd, async (reaction, user) => {
	if (user.bot) return;
	const guildId = reaction.message.guildId || reaction.message.guild?.id;
	if (!guildId) return;

	const messageId = reaction.message.id;
	const emojiKey = reaction.emoji.id || reaction.emoji.name;

	try {
		// 1. Fast check: Only query Discord REST if this message actually has reaction roles
		const rawMap = await database.getGuildVar(guildId, 'reaction_roles');
		const mappings = parseReactionRolesMap(rawMap);
		const messageMappings = mappings[messageId];
		if (!messageMappings || !messageMappings[emojiKey]) return;

		const mapEntry = messageMappings[emojiKey];
		if (typeof mapEntry === 'object' && mapEntry.enabled === false) {
			return; // Ignore disabled reaction role mapping
		}
		const roleId = typeof mapEntry === 'object' ? mapEntry.roleId : mapEntry;

		// 2. Fetch partials only when confirmed valid
		if (reaction.partial) {
			await discordCall('resolving a partial reaction', () => reaction.fetch(), null);
		}
		if (reaction.message && reaction.message.partial) {
			await discordCall('resolving a partial reaction message', () => reaction.message.fetch(), null);
		}

		const guild = reaction.message.guild || client.guilds.cache.get(guildId);
		if (!guild) return;

		const role = guild.roles.cache.get(roleId);
		if (role) {
			// Cache first, because a member already on the gateway costs nothing.
			// The fetch behind it is a real request, so it goes through the guard
			// rather than a .catch that would hide a refusal from it.
			const member = guild.members.cache.get(user.id)
				|| await discordCall('fetching a reaction member', () => guild.members.fetch(user.id), null);
			if (member) {
				const botMember = guild.members.me;
				if (botMember && botMember.permissions.has(PermissionFlagsBits.ManageRoles) && botMember.roles.highest.position > role.position) {
					await member.roles.add(role);
					BotLogs(guild.name, `${COLOR.green}Reaction role assigned: added ${COLOR.white}${role.name}${COLOR.green} to user ${COLOR.white}${user.tag || user.username} for emoji ${COLOR.white}${reaction.emoji.name}`);

					database.logAuditEvent(
						guildId,
						'REACTION_ROLE',
						user.id,
						user.tag || user.username,
						`Added role @${role.name} via reaction ${reaction.emoji.name}`,
						guild.name
					).catch(() => undefined);
				}
				else {
					BotLogs(guild.name, `${COLOR.yellow}Warning: Failed to assign reaction role ${COLOR.white}${role.name}${COLOR.yellow} (missing permissions)`);
				}
			}
		}
	}
	catch (error) {
		BotLogs('SYSTEM', `Error assigning reaction role: ${error.toString()}`);
	}
});

client.on(Events.MessageReactionRemove, async (reaction, user) => {
	if (user.bot) return;
	const guildId = reaction.message.guildId || reaction.message.guild?.id;
	if (!guildId) return;

	const messageId = reaction.message.id;
	const emojiKey = reaction.emoji.id || reaction.emoji.name;

	try {
		// 1. Fast check: Only query Discord REST if this message actually has reaction roles
		const rawMap = await database.getGuildVar(guildId, 'reaction_roles');
		const mappings = parseReactionRolesMap(rawMap);
		const messageMappings = mappings[messageId];
		if (!messageMappings || !messageMappings[emojiKey]) return;

		const mapEntry = messageMappings[emojiKey];
		if (typeof mapEntry === 'object' && mapEntry.enabled === false) {
			return; // Ignore disabled reaction role mapping
		}
		const roleId = typeof mapEntry === 'object' ? mapEntry.roleId : mapEntry;
		const mode = typeof mapEntry === 'object' ? (mapEntry.mode || 'toggle') : 'toggle';

		if (mode === 'give_only') {
			return; // Give-only mode preserves role when reaction is removed
		}

		// 2. Fetch partials only when confirmed valid
		if (reaction.partial) {
			await discordCall('resolving a partial reaction', () => reaction.fetch(), null);
		}
		if (reaction.message && reaction.message.partial) {
			await discordCall('resolving a partial reaction message', () => reaction.message.fetch(), null);
		}

		const guild = reaction.message.guild || client.guilds.cache.get(guildId);
		if (!guild) return;

		const role = guild.roles.cache.get(roleId);
		if (role) {
			// Cache first, because a member already on the gateway costs nothing.
			// The fetch behind it is a real request, so it goes through the guard
			// rather than a .catch that would hide a refusal from it.
			const member = guild.members.cache.get(user.id)
				|| await discordCall('fetching a reaction member', () => guild.members.fetch(user.id), null);
			if (member) {
				const botMember = guild.members.me;
				if (botMember && botMember.permissions.has(PermissionFlagsBits.ManageRoles) && botMember.roles.highest.position > role.position) {
					await member.roles.remove(role);
					BotLogs(guild.name, `${COLOR.green}Reaction role removed: took ${COLOR.white}${role.name}${COLOR.green} from user ${COLOR.white}${user.tag || user.username} for emoji ${COLOR.white}${reaction.emoji.name}`);

					database.logAuditEvent(
						guildId,
						'REACTION_ROLE',
						user.id,
						user.tag || user.username,
						`Removed role @${role.name} via reaction remove ${reaction.emoji.name}`,
						guild.name
					).catch(() => undefined);
				}
				else {
					BotLogs(guild.name, `${COLOR.yellow}Warning: Failed to remove reaction role ${COLOR.white}${role.name}${COLOR.yellow} (missing permissions)`);
				}
			}
		}
	}
	catch (error) {
		BotLogs('SYSTEM', `Error removing reaction role: ${error.toString()}`);
	}
});

let shutdownStarted = false;
let shutdownPromise = null;

function shutdownBot(reason, exitCode = 0) {
	if (shutdownStarted) return shutdownPromise;
	shutdownStarted = true;
	BotLogs('SYSTEM', `${COLOR.yellow}Shutting down Discord Bot (${reason})...`);
	const forcedExit = setTimeout(() => process.exit(exitCode), 5_000);
	forcedExit.unref?.();
	shutdownPromise = (async () => {
		roleSyncWorker?.stop();
		try {
			const { audioQueueManager } = require('./audio_queue.js');
			audioQueueManager.clearAllQueues();
		}
		catch (error) {
			BotLogs('SYSTEM', `${COLOR.red}Audio queue shutdown cleanup failed: ${error.message}`);
		}
		try { client.destroy(); }
		catch (error) { BotLogs('SYSTEM', `${COLOR.red}Discord client shutdown failed: ${error.message}`); }
		await Promise.allSettled([
			database.close(),
			require('../../core/index.js').db.close({ permanent: true }),
			healthLog.close({ permanent: true }),
		]);
		clearTimeout(forcedExit);
		process.exit(exitCode);
	})();
	return shutdownPromise;
}

process.once('SIGINT', () => void shutdownBot('SIGINT'));
process.once('SIGTERM', () => void shutdownBot('SIGTERM'));

process.on('message', async (msg) => {
	if (!msg) return;
	if (msg.type === 'shutdown') {
		void shutdownBot(msg.reason || 'Supervisor shutdown');
		return;
	}

	if (msg.type === 'discord_block') {
		// Another process on this box was refused. The ban is on the IP, so it
		// is ours too — stop now rather than finding out the same way it did.
		if (discordBlock.adopt(msg.untilMs)) {
			BotLogs('SYSTEM', `${COLOR.yellow}Discord is blocking this server's IP (reported elsewhere). Pausing Discord calls for ${Math.round(discordBlock.retryAfterSeconds() / 60)} minutes.`);
		}
		return;
	}
	if (msg.type === 'clear_discord_block') {
		discordBlock.clear();
		BotLogs('SYSTEM', `${COLOR.green}Discord rate-limit block guard reset via Supervisor.`);
		return;
	}

	if (msg.type === 'ping') {
		BotLogs('SYSTEM', `${COLOR.green}Received Ping IPC from Web Server! Bot is alive and responsive! (Ready: ${client.isReady()})`);
	}
	else if (msg.type === 'verify_console_authority' || msg.type === 'verify_console_roles') {
		try {
			if (msg.type === 'verify_console_roles' && !Array.isArray(msg.roleIds)) throw Object.assign(new Error('Invalid role list.'), { status: 400 });
			const context = msg.type === 'verify_console_roles' && msg.roleIds.length
				? await consoleAuthorization.authorizeRoleMutation(client, discordCall, msg)
				: await consoleAuthorization.authorizeConsole(client, discordCall, msg.type === 'verify_console_roles' ? { ...msg, permission: 'roles' } : msg);
			if (msg.type === 'verify_console_roles') {
				for (const id of msg.roleIds) consoleAuthorization.assertRole(context, id);
			}
			if (process.send) process.send({ target: 'web', type: 'console_authority_response', reqId: msg.reqId, success: true,
				access: { isAdmin: context.isAdmin, isOwner: context.isOwner, isMember: true } });
		} catch (error) {
			if (process.send) process.send({ target: 'web', type: 'console_authority_response', reqId: msg.reqId, success: false, status: error.status || 503, error: error.message });
		}
	}
	else if (msg.type === 'check_guilds_presence') {
		const presence = {};
		const guildInfo = {};
		if (msg.guildIds && Array.isArray(msg.guildIds)) {
			for (const id of msg.guildIds) {
				const g = client.guilds.cache.get(id);
				presence[id] = !!g;
				if (g) {
					guildInfo[id] = {
						memberCount: g.memberCount,
						banner: g.bannerURL ? g.bannerURL({ size: 512 }) : null,
						splash: g.splashURL ? g.splashURL({ size: 512 }) : null,
						icon: g.iconURL ? g.iconURL({ size: 128 }) : null,
					};
				}
			}
		}
		if (process.send) {
			process.send({ target: 'web', type: 'guilds_presence_response', reqId: msg.reqId, presence, guildInfo });
		}
	}
	else if (msg.type === 'payment_notice') {
		const result = await require('../../adapters/notifications/discord-delivery').deliverNotice(msg, {
			users: client.users, discordCall, isBlocked: () => discordBlock.blocked(), noticeComponents,
			prepareWorkflow: require('../../core/notifications').prepareWorkflowDelivery,
			wait: ms => new Promise(resolve => setTimeout(resolve, ms)),
		});
		if (process.send) {
			process.send({ target: 'web', type: 'payment_notice_response', reqId: msg.reqId, ...result });
		}
	}
	else if (msg.type === 'bill_card_refresh') {
		// The web changed a bill (its payee); the card in the bill's thread is
		// redrawn so it does not keep naming the old one.
		let refreshed = false;
		try {
			if (!discordBlock.blocked()) {
				refreshed = await require('../../commands/utility/event.js').redrawBillCard(client, require('../../core/index.js'), String(msg.code || ''));
			}
		}
		catch (error) {
			BotLogs('Megu', `${COLOR.red}Could not redraw the card of ${msg.code}: ${error.message}`);
		}
		if (process.send) process.send({ target: 'web', type: 'bill_card_refresh_response', reqId: msg.reqId, refreshed });
	}
	else if (msg.type === 'validate_project_channel' || msg.type === 'project_channel_notice') {
		const guild = client.guilds.cache.get(String(msg.guildId || ''));
		let channel = guild?.channels.cache.get(String(msg.channelId || '')) || null;
		if (guild && !channel) channel = await discordCall('validating a project channel', () => guild.channels.fetch(String(msg.channelId || '')), null);
		const permissions = channel?.permissionsFor(client.user);
		const valid = Boolean(channel?.isTextBased?.() && !channel?.isDMBased?.()
			&& permissions?.has(PermissionFlagsBits.ViewChannel) && permissions?.has(PermissionFlagsBits.SendMessages));
		if (msg.type === 'validate_project_channel') {
			if (process.send) process.send({ target: 'web', type: 'validate_project_channel_response', reqId: msg.reqId, valid, name: valid ? channel.name : null });
		}
		else {
			let delivered = false;
			let error = null;
			// A bill's own messages name who owes what. They go into the private
			// thread of the people on the bill, never a channel the whole server
			// reads. Checked here, after the lookup, because only the bot can
			// tell a thread from a channel.
			const notPrivate = Boolean(msg.privateOnly && valid && channel.type !== ChannelType.PrivateThread);
			if (valid && !notPrivate && !discordBlock.blocked()) {
				const content = String(msg.message || '').slice(0, 1900);
				delivered = Boolean(content && await discordCall('sending a project channel notice', () => channel.send({ content, components: noticeComponents(msg.cta, msg.defer?.code ? { code: msg.defer.code, payLabel: msg.defer.payLabel } : null), allowedMentions: { parse: [] } }).then(() => true), false));
			}
			if (!valid) error = 'The configured channel is unavailable or Megu cannot send there';
			else if (notPrivate) error = 'The channel is not a private thread, so amounts are not posted there';
			else if (discordBlock.blocked()) error = 'Discord is temporarily blocking this server';
			else if (!delivered) error = 'Discord did not accept the channel message';
			if (process.send) process.send({ target: 'web', type: 'project_channel_notice_response', reqId: msg.reqId, delivered, error, notPrivate });
		}
	}
	else if (msg.type === 'get_guild_details') {
		const guild = client.guilds.cache.get(msg.guildId);
		if (!guild) {
			if (process.send) {
				process.send({ target: 'web', type: 'guild_details_response', reqId: msg.reqId, exists: false });
			}
			return;
		}

		const channels = guild.channels.cache
			.filter(c => c.type === 0 || c.type === 2)
			.map(c => ({
				id: c.id,
				name: c.name,
				type: c.type,
				parentName: c.parent ? c.parent.name : 'General Channels',
				position: c.rawPosition || c.position || 0,
			}))
			.sort((a, b) => a.position - b.position);

		if (msg.summary) {
			process.send?.({
				target: 'web', type: 'guild_details_response', reqId: msg.reqId, exists: true,
				name: guild.name, icon: guild.iconURL(), preferredLocale: guild.preferredLocale,
				channels, memberCount: guild.memberCount, roleCount: guild.roles.cache.size,
				roles: msg.roleOptions ? guild.roles.cache
					.map(role => ({ id: role.id, name: role.name, hexColor: role.hexColor, position: role.position }))
					.sort((left, right) => right.position - left.position) : undefined,
			});
			return;
		}

		// The gateway cache first, because it is already in memory and costs
		// Discord nothing. `GET /guilds/{id}/members?limit=1000` is the most
		// expensive thing this bot asks for, and this screen used to ask for it
		// on every page load.
		let members = mapGuildMembers(guild);

		// If cache is empty on cold boot, populate it using deduplicated 5-min cooldown helper
		if (members.length === 0) {
			await ensureGuildMembersCached(guild, { limit: 100 });
			members = mapGuildMembers(guild);
		}

		members.sort((a, b) => a.displayName.localeCompare(b.displayName, undefined, { sensitivity: 'base' }));

		// Tally role member counts directly from members list
		const roleMemberCounts = new Map();
		for (const member of members) {
			for (const rId of member.roles) {
				roleMemberCounts.set(rId, (roleMemberCounts.get(rId) || 0) + 1);
			}
		}

		const botMember = guild.members.me;
		const botHighestPosition = botMember ? botMember.roles.highest.position : 0;

		const roles = guild.roles.cache
			.map(r => {
				const directCount = roleMemberCounts.get(r.id) || (r.members ? r.members.size : 0);
				return {
					id: r.id,
					name: r.name,
					color: r.color,
					hexColor: r.hexColor,
					hoist: r.hoist,
					mentionable: r.mentionable,
					position: r.position,
					managed: r.managed,
					memberCount: r.name === '@everyone' ? guild.memberCount : directCount,
					canManage: r.name !== '@everyone' && !r.managed && r.position < botHighestPosition,
				};
			})
			.sort((a, b) => b.position - a.position);

		if (process.send) {
			process.send({
				target: 'web',
				type: 'guild_details_response',
				reqId: msg.reqId,
				exists: true,
				name: guild.name,
				channels,
				roles,
				members,
				icon: guild.iconURL(),
				preferredLocale: guild.preferredLocale || null,
			});
		}
	}
	else if (msg.type === 'get_guild_locale') {
		// From the gateway cache only. The web process asks this for a link
		// preview, and a preview must never cost a Discord request.
		const guild = client.guilds.cache.get(String(msg.guildId || ''));
		if (process.send) process.send({ target: 'web', type: 'guild_locale_response', reqId: msg.reqId, preferredLocale: guild?.preferredLocale || null });
	}
	else if (msg.type === 'create_guild_role') {
		try {
			const authority = await consoleAuthorization.authorizeRoleMutation(client, discordCall, msg);
			const { guild } = authority;
			if (!guild) {
				if (process.send) process.send({ target: 'web', type: 'create_role_response', reqId: msg.reqId, success: false, error: 'Server not found.' });
				return;
			}

			const botMember = guild.members.me;
			if (!botMember.permissions.has(PermissionFlagsBits.ManageRoles)) {
				if (process.send) process.send({ target: 'web', type: 'create_role_response', reqId: msg.reqId, success: false, error: 'Bot lacks Manage Roles permission in this server.' });
				return;
			}

			if ((!authority.isOwner && authority.caller.roles.highest.position < 1) || authority.bot.roles.highest.position < 1) throw Object.assign(new Error('No role position below caller/bot hierarchy.'), { status: 403 });
			const { name, color, hoist, mentionable } = msg.roleData || {};
			const newRole = await guild.roles.create({
				name: name || 'new role',
				color: color || '#99aab5',
				hoist: !!hoist,
				mentionable: !!mentionable,
				reason: `Role created via Web Dashboard by ${msg.actor || 'Administrator'}`,
			});

			BotLogs(guild.name, `${COLOR.green}Created role @${newRole.name} (ID: ${newRole.id}) via Web Dashboard.`);
			if (process.send) {
				process.send({
					target: 'web',
					type: 'create_role_response',
					reqId: msg.reqId,
					success: true,
					role: {
						id: newRole.id,
						name: newRole.name,
						color: newRole.color,
						hexColor: newRole.hexColor,
						hoist: newRole.hoist,
						mentionable: newRole.mentionable,
						position: newRole.position,
						managed: newRole.managed,
						memberCount: 0,
						canManage: true,
					},
				});
			}
		}
		catch (err) {
			BotLogs('SYSTEM', `${COLOR.red}Error creating role: ${err.message}`);
			if (process.send) process.send({ target: 'web', type: 'create_role_response', reqId: msg.reqId, success: false, status: err.status || 500, error: err.message });
		}
	}
	else if (msg.type === 'update_guild_role') {
		try {
			const authority = await consoleAuthorization.authorizeRoleMutation(client, discordCall, msg);
			const { guild } = authority;
			if (!guild) {
				if (process.send) process.send({ target: 'web', type: 'update_role_response', reqId: msg.reqId, success: false, error: 'Server not found.' });
				return;
			}

			const role = consoleAuthorization.assertRole(authority, msg.roleId, { everyone: true });
			if (!role) {
				if (process.send) process.send({ target: 'web', type: 'update_role_response', reqId: msg.reqId, success: false, error: 'Role not found.' });
				return;
			}

			if (role.managed) {
				if (process.send) process.send({ target: 'web', type: 'update_role_response', reqId: msg.reqId, success: false, error: 'Managed integration roles cannot be edited.' });
				return;
			}

			const botMember = guild.members.me;
			if (role.position >= botMember.roles.highest.position && guild.ownerId !== client.user.id) {
				if (process.send) process.send({ target: 'web', type: 'update_role_response', reqId: msg.reqId, success: false, error: 'Cannot edit role positioned higher than or equal to bot highest role.' });
				return;
			}

			const { name, color, hoist, mentionable } = msg.roleData || {};
			const editPayload = { reason: `Role updated via Web Dashboard by ${msg.actor || 'Administrator'}` };
			if (name !== undefined && role.name !== '@everyone') editPayload.name = name;
			if (color !== undefined) editPayload.color = color;
			if (hoist !== undefined) editPayload.hoist = !!hoist;
			if (mentionable !== undefined) editPayload.mentionable = !!mentionable;

			const updatedRole = await role.edit(editPayload);
			BotLogs(guild.name, `${COLOR.green}Updated role @${updatedRole.name} (ID: ${updatedRole.id}) via Web Dashboard.`);

			if (process.send) {
				process.send({
					target: 'web',
					type: 'update_role_response',
					reqId: msg.reqId,
					success: true,
					role: {
						id: updatedRole.id,
						name: updatedRole.name,
						color: updatedRole.color,
						hexColor: updatedRole.hexColor,
						hoist: updatedRole.hoist,
						mentionable: updatedRole.mentionable,
						position: updatedRole.position,
						managed: updatedRole.managed,
						memberCount: updatedRole.members.size,
						canManage: true,
					},
				});
			}
		}
		catch (err) {
			BotLogs('SYSTEM', `${COLOR.red}Error updating role: ${err.message}`);
			if (process.send) process.send({ target: 'web', type: 'update_role_response', reqId: msg.reqId, success: false, status: err.status || 500, error: err.message });
		}
	}
	else if (msg.type === 'delete_guild_role') {
		try {
			const authority = await consoleAuthorization.authorizeRoleMutation(client, discordCall, msg);
			const { guild } = authority;
			if (!guild) {
				if (process.send) process.send({ target: 'web', type: 'delete_role_response', reqId: msg.reqId, success: false, error: 'Server not found.' });
				return;
			}

			const role = consoleAuthorization.assertRole(authority, msg.roleId);
			if (!role) {
				if (process.send) process.send({ target: 'web', type: 'delete_role_response', reqId: msg.reqId, success: false, error: 'Role not found.' });
				return;
			}

			if (role.name === '@everyone' || role.managed) {
				if (process.send) process.send({ target: 'web', type: 'delete_role_response', reqId: msg.reqId, success: false, error: 'Cannot delete @everyone or managed integration roles.' });
				return;
			}

			const botMember = guild.members.me;
			if (role.position >= botMember.roles.highest.position) {
				if (process.send) process.send({ target: 'web', type: 'delete_role_response', reqId: msg.reqId, success: false, error: 'Cannot delete role positioned higher than bot role.' });
				return;
			}

			const roleName = role.name;
			await role.delete(`Deleted via Web Dashboard by ${msg.actor || 'Administrator'}`);
			BotLogs(guild.name, `${COLOR.green}Deleted role @${roleName} (ID: ${msg.roleId}) via Web Dashboard.`);

			if (process.send) {
				process.send({
					target: 'web',
					type: 'delete_role_response',
					reqId: msg.reqId,
					success: true,
					roleId: msg.roleId,
					roleName,
				});
			}
		}
		catch (err) {
			BotLogs('SYSTEM', `${COLOR.red}Error deleting role: ${err.message}`);
			if (process.send) process.send({ target: 'web', type: 'delete_role_response', reqId: msg.reqId, success: false, status: err.status || 500, error: err.message });
		}
	}
	else if (msg.type === 'get_guild_members') {
		try {
			const guild = client.guilds.cache.get(msg.guildId);
			if (!guild) {
				if (process.send) process.send({ target: 'web', type: 'get_members_response', reqId: msg.reqId, success: false, error: 'Server not found.' });
				return;
			}

			const queryText = (msg.query || '').trim();

			// Search what is already in memory first. Typing in the Member
			// Manager search box used to mean a request per keystroke-ish
			// refresh, on one of the tightest per-guild buckets there is.
			let members = mapGuildMembers(guild, queryText);

			// If query not found in cache, perform search with in-flight deduplication and cooldown
			if (members.length === 0) {
				await ensureGuildMembersCached(guild, { limit: 100, query: queryText });
				members = mapGuildMembers(guild, queryText);
			}

			members.sort((a, b) => a.displayName.localeCompare(b.displayName, undefined, { sensitivity: 'base' }));
			BotLogs(guild.name, `${COLOR.green}Retrieved ${members.length} members for Member Manager.`);

			if (process.send) {
				process.send({
					target: 'web',
					type: 'get_members_response',
					reqId: msg.reqId,
					success: true,
					members,
				});
			}
		}
		catch (err) {
			BotLogs('SYSTEM', `${COLOR.red}Error in get_guild_members: ${err.message}`);
			if (process.send) process.send({ target: 'web', type: 'get_members_response', reqId: msg.reqId, success: false, error: err.message });
		}
	}
	else if (msg.type === 'verify_company_guild_owner') {
		try {
			const guildId = String(msg.guildId || '');
			const discordUserId = String(msg.discordUserId || '');
			if (!/^\d{17,20}$/.test(guildId) || !/^\d{17,20}$/.test(discordUserId)) throw new Error('Invalid company verification request');
			// force avoids treating cached ownership as permission evidence.
			const guild = await discordCall('verifying company ownership', () => client.guilds.fetch({ guild: guildId, force: true }), null);
			if (!guild) throw new Error('Company verification unavailable');
			if (process.send) process.send({ target: 'web', type: 'company_guild_owner_response', reqId: msg.reqId, success: true,
				verification: { available: true, guildId, isOwner: guild.ownerId === discordUserId, botPresent: true, name: guild.name, icon: guild.icon || null } });
		}
		catch {
			if (process.send) process.send({ target: 'web', type: 'company_guild_owner_response', reqId: msg.reqId, success: false });
		}
	}
	else if (msg.type === 'get_team_role_sync_capabilities') {
		const capability = process.env.MEGU_TEAM_ROLE_SYNC_ENABLED === '1' ? await require('../../adapters/discord/server-role-sync').refreshCapabilities(client, discordCall) : { available: false, reason: 'sync_disabled' };
		if (process.send) process.send({ target: 'web', type: 'team_role_sync_capabilities_response', reqId: msg.reqId, success: true, capability });
	}
	else if (msg.type === 'verify_company_guild_member') {
		try {
			const guildId = String(msg.guildId || '');
			const discordUserId = String(msg.discordUserId || '');
			if (!/^\d{17,20}$/.test(guildId) || !/^\d{17,20}$/.test(discordUserId)) throw new Error('Invalid company verification request');
			const result = await require('../../adapters/discord/server-role-sync').verifyGuildMember(client, discordCall, { guildId, discordUserId, management: msg.verifyPermissions === true });
			if (!result.available) throw new Error('Company verification unavailable');
			if (process.send) process.send({ target: 'web',type: 'company_guild_member_response',reqId: msg.reqId,success: true,
				verification: result });
		} catch {
			if (process.send) process.send({ target: 'web',type: 'company_guild_member_response',reqId: msg.reqId,success: false });
		}
	}
	else if (msg.type === 'get_team_guild_roles') {
		try {
			const guildId = String(msg.guildId || '');
			if (!/^\d{17,20}$/.test(guildId)) throw new Error('Invalid guild');
			const guild = client.guilds.cache.get(guildId);
			if (!guild) throw new Error('Server unavailable');
			const fetched = await discordCall('fetching team role options', () => guild.roles.fetch(), null);
			if (!fetched) throw new Error('Roles unavailable');
			const roles = fetched.filter(role => role.id !== guildId && !role.managed)
				.map(role => ({ id: role.id, guildId, name: role.name, color: role.hexColor, position: role.position, managed: false }))
				.sort((a, b) => b.position - a.position || a.id.localeCompare(b.id));
			if (process.send) process.send({ target: 'web', type: 'team_guild_roles_response', reqId: msg.reqId, success: true, guildId, roles });
		} catch {
			if (process.send) process.send({ target: 'web', type: 'team_guild_roles_response', reqId: msg.reqId, success: false });
		}
	}
	else if (msg.type === 'get_team_guild_roster') {
		try {
			const guild = client.guilds.cache.get(String(msg.guildId || ''));
			if (!guild) {
				if (process.send) process.send({ target: 'web', type: 'team_guild_roster_response', reqId: msg.reqId, success: false, error: 'Server not found.' });
				return;
			}
			const queryText = String(msg.query || '').trim().slice(0, 120);
			const roleId = /^\d{17,20}$/.test(String(msg.roleId || '')) ? String(msg.roleId) : '';
			const roleIds = Array.isArray(msg.roleIds) ? msg.roleIds.filter(id => /^\d{17,20}$/.test(id)).slice(0, 50) : [];
			const eligible = member => !member.isBot && (!roleId || member.roles.includes(roleId)) && (!roleIds.length || roleIds.some(id => member.roles.includes(id)));
			const limit = Math.min(100, Math.max(1, Number(msg.limit) || 30));
			const offset = Math.max(0, Number(msg.offset) || 0);
			let members = mapGuildMembers(guild, queryText).filter(eligible);
			if (members.length === 0 && guild.members.cache.size === 0) {
				await ensureGuildMembersCached(guild, { limit: 100, query: queryText });
				members = mapGuildMembers(guild, queryText).filter(eligible);
			}
			members.sort((a, b) => a.displayName.localeCompare(b.displayName, undefined, { sensitivity: 'base' }) || a.id.localeCompare(b.id));
			const total = members.length;
			const page = members.slice(offset, offset + limit).map(member => ({ ...member, avatarUrl: member.avatar }));
			const roles = guild.roles.cache
				.filter(role => role.id !== guild.id && !role.managed)
				.map(role => ({ id: role.id, name: role.name, color: role.hexColor, position: role.position }))
				.sort((a, b) => b.position - a.position);
			if (process.send) process.send({
				target: 'web', type: 'team_guild_roster_response', reqId: msg.reqId, success: true,
				guildId: guild.id, partial: true,
				members: page, roles, total, nextOffset: offset + page.length < total ? offset + page.length : null,
			});
		}
		catch (err) {
			BotLogs('SYSTEM', `${COLOR.red}Error in get_team_guild_roster: ${err.message}`);
			if (process.send) process.send({ target: 'web', type: 'team_guild_roster_response', reqId: msg.reqId, success: false, error: err.message });
		}
	}
	else if (msg.type === 'modify_member_role') {
		try {
			const authority = await consoleAuthorization.authorizeRoleMutation(client, discordCall, msg);
			const { guild } = authority;
			if (!guild) {
				if (process.send) process.send({ target: 'web', type: 'modify_member_role_response', reqId: msg.reqId, success: false, error: 'Server not found.' });
				return;
			}

			const member = await consoleAuthorization.authorizeTarget(authority, discordCall, msg.memberId);
			if (!member) {
				if (process.send) process.send({ target: 'web', type: 'modify_member_role_response', reqId: msg.reqId, success: false, error: 'Member not found in server.' });
				return;
			}

			const role = consoleAuthorization.assertRole(authority, msg.roleId);
			if (!role) {
				if (process.send) process.send({ target: 'web', type: 'modify_member_role_response', reqId: msg.reqId, success: false, error: 'Role not found.' });
				return;
			}

			const botMember = guild.members.me;
			if (role.position >= botMember.roles.highest.position) {
				if (process.send) process.send({ target: 'web', type: 'modify_member_role_response', reqId: msg.reqId, success: false, error: 'Cannot modify role positioned higher than bot role.' });
				return;
			}

			if (msg.action === 'add') {
				await member.roles.add(role, `Assigned via Web Dashboard by ${msg.actor || 'Administrator'}`);
				BotLogs(guild.name, `${COLOR.green}Assigned role @${role.name} to member ${member.user.username} via Web Dashboard.`);
			}
			else {
				await member.roles.remove(role, `Removed via Web Dashboard by ${msg.actor || 'Administrator'}`);
				BotLogs(guild.name, `${COLOR.green}Removed role @${role.name} from member ${member.user.username} via Web Dashboard.`);
			}

			if (process.send) {
				process.send({
					target: 'web',
					type: 'modify_member_role_response',
					reqId: msg.reqId,
					success: true,
					memberId: member.id,
					roleId: role.id,
					action: msg.action,
					roles: Array.from(member.roles.cache.keys()).filter(id => id !== guild.id),
				});
			}
		}
		catch (err) {
			BotLogs('SYSTEM', `${COLOR.red}Error modifying member role: ${err.message}`);
			if (process.send) process.send({ target: 'web', type: 'modify_member_role_response', reqId: msg.reqId, success: false, status: err.status || 500, error: err.message });
		}
	}
	else if (msg.type === 'set_member_roles') {
		try {
			const authority = await consoleAuthorization.authorizeRoleMutation(client, discordCall, msg);
			const { guild } = authority;
			if (!guild) {
				if (process.send) process.send({ target: 'web', type: 'set_member_roles_response', reqId: msg.reqId, success: false, error: 'Server not found.' });
				return;
			}

			const member = await consoleAuthorization.authorizeTarget(authority, discordCall, msg.memberId);
			if (!member) {
				if (process.send) process.send({ target: 'web', type: 'set_member_roles_response', reqId: msg.reqId, success: false, error: 'Member not found in server.' });
				return;
			}

			const finalRoleIds = consoleAuthorization.batchRoles(authority, member, msg.roleIds);

			await member.roles.set(finalRoleIds, `Batch role update via Web Dashboard by ${msg.actor || 'Administrator'}`);
			BotLogs(guild.name, `${COLOR.green}Updated roles for member ${member.user.username} via Web Dashboard (${finalRoleIds.length} active roles).`);

			if (process.send) {
				process.send({
					target: 'web',
					type: 'set_member_roles_response',
					reqId: msg.reqId,
					success: true,
					memberId: member.id,
					roles: Array.from(member.roles.cache.keys()).filter(id => id !== guild.id),
				});
			}
		}
		catch (err) {
			BotLogs('SYSTEM', `${COLOR.red}Error setting member roles: ${err.message}`);
			if (process.send) process.send({ target: 'web', type: 'set_member_roles_response', reqId: msg.reqId, success: false, status: err.status || 500, error: err.message });
		}
	}
	else if (msg.type === 'send_custom_embed') {
		try {
			const guild = client.guilds.cache.get(msg.guildId);
			if (!guild) {
				if (process.send) process.send({ target: 'web', type: 'send_embed_response', reqId: msg.reqId, success: false, error: 'Bot is not in this server.' });
				return;
			}

			const channel = guild.channels.cache.get(msg.channelId);
			if (!channel || !channel.isTextBased()) {
				if (process.send) process.send({ target: 'web', type: 'send_embed_response', reqId: msg.reqId, success: false, error: 'Text channel not found.' });
				return;
			}

			const embedData = msg.embedData || {};
			const embed = new EmbedBuilder();

			if (embedData.title) embed.setTitle(embedData.title);
			if (embedData.titleUrl || embedData.url) embed.setURL(embedData.titleUrl || embedData.url);
			if (embedData.description) embed.setDescription(embedData.description);
			if (embedData.color) embed.setColor(embedData.color);
			if (embedData.imageUrl) embed.setImage(embedData.imageUrl);
			if (embedData.thumbnailUrl) embed.setThumbnail(embedData.thumbnailUrl);
			if (embedData.footerText) {
				embed.setFooter({
					text: embedData.footerText,
					iconURL: embedData.footerIconUrl || undefined,
				});
			}
			if (embedData.authorName) {
				embed.setAuthor({
					name: embedData.authorName,
					iconURL: embedData.authorIconUrl || undefined,
					url: embedData.authorUrl || undefined,
				});
			}
			if (embedData.includeTimestamp || embedData.timestamp) {
				embed.setTimestamp();
			}
			if (Array.isArray(embedData.fields) && embedData.fields.length > 0) {
				const validFields = embedData.fields
					.filter(f => f && f.name && f.value)
					.map(f => ({
						name: String(f.name).slice(0, 256),
						value: String(f.value).slice(0, 1024),
						inline: !!f.inline,
					}));
				if (validFields.length > 0) {
					embed.addFields(validFields);
				}
			}

			await channel.send({ embeds: [embed] });
			BotLogs(guild.name, `${COLOR.green}Sent rich custom embed to channel #${channel.name} via Web Dashboard.`);

			if (process.send) process.send({ target: 'web', type: 'send_embed_response', reqId: msg.reqId, success: true });
		}
		catch (error) {
			BotLogs('SYSTEM', `${COLOR.red}Error sending embed via IPC: ${error.toString()}`);
			if (process.send) process.send({ target: 'web', type: 'send_embed_response', reqId: msg.reqId, success: false, error: error.message });
		}
	}
	else if (msg.type === 'get_bot_stats') {
		const pingMs = Math.round(client.ws.ping || 0);
		const guildsCount = client.guilds.cache.size;
		const usersCount = client.users.cache.size;
		const guilds = client.guilds.cache.map(g => ({
			id: g.id,
			name: g.name,
			memberCount: g.memberCount,
		}));
		const { audioQueueManager } = require('./audio_queue.js');
		const voiceConnectionsCount = audioQueueManager.players ? audioQueueManager.players.size : 0;

		if (process.send) {
			process.send({
				target: 'web',
				type: 'bot_stats_response',
				reqId: msg.reqId,
				exists: true,
				pingMs,
				guildsCount,
				usersCount,
				voiceConnectionsCount,
				readyTimestamp: client.customReadyTimestamp || client.readyTimestamp,
				guilds,
			});
		}
	}
	else if (msg.type === 'get_audio_queues') {
		try {
			const { audioQueueManager } = require('./audio_queue.js');
			const queues = audioQueueManager.getAllQueues();
			if (process.send) {
				process.send({
					target: 'web',
					type: 'get_audio_queues_response',
					reqId: msg.reqId,
					success: true,
					queues,
				});
			}
		}
		catch (err) {
			if (process.send) {
				process.send({
					target: 'web',
					type: 'get_audio_queues_response',
					reqId: msg.reqId,
					success: false,
					error: err.message,
					queues: [],
				});
			}
		}
	}
	else if (msg.type === 'skip_audio_queue') {
		try {
			const { audioQueueManager } = require('./audio_queue.js');
			const result = audioQueueManager.skipCurrent(msg.guildId);
			if (process.send) {
				process.send({
					target: 'web',
					type: 'skip_audio_queue_response',
					reqId: msg.reqId,
					success: result,
				});
			}
		}
		catch (err) {
			if (process.send) {
				process.send({
					target: 'web',
					type: 'skip_audio_queue_response',
					reqId: msg.reqId,
					success: false,
					error: err.message,
				});
			}
		}
	}
	else if (msg.type === 'remove_audio_queue_item') {
		try {
			const { audioQueueManager } = require('./audio_queue.js');
			const result = audioQueueManager.removeItem(msg.guildId, msg.itemId);
			if (process.send) {
				process.send({
					target: 'web',
					type: 'remove_audio_queue_item_response',
					reqId: msg.reqId,
					success: result,
				});
			}
		}
		catch (err) {
			if (process.send) {
				process.send({
					target: 'web',
					type: 'remove_audio_queue_item_response',
					reqId: msg.reqId,
					success: false,
					error: err.message,
				});
			}
		}
	}
	else if (msg.type === 'clear_guild_audio_queue') {
		try {
			const { audioQueueManager } = require('./audio_queue.js');
			audioQueueManager.clearQueue(msg.guildId);
			if (process.send) {
				process.send({
					target: 'web',
					type: 'clear_guild_audio_queue_response',
					reqId: msg.reqId,
					success: true,
				});
			}
		}
		catch (err) {
			if (process.send) {
				process.send({
					target: 'web',
					type: 'clear_guild_audio_queue_response',
					reqId: msg.reqId,
					success: false,
					error: err.message,
				});
			}
		}
	}
	else if (msg.type === 'force_add_audio_queue') {
		try {
			const { addToQueue } = require('./audio_queue.js');
			const guild = client.guilds.cache.get(msg.guildId);
			if (!guild) {
				if (process.send) process.send({ target: 'web', type: 'force_add_audio_queue_response', reqId: msg.reqId, success: false, error: 'Server not found or bot not in server.' });
				return;
			}

			const session = getActiveVoiceSession(guild);
			const connection = session?.connection;
			if (!connection) {
				if (process.send) process.send({ target: 'web', type: 'force_add_audio_queue_response', reqId: msg.reqId, success: false, error: 'Megu is not connected to a ready voice channel.' });
				return;
			}

			let isSound = false;
			let soundFile = null;
			if (msg.sound) {
				const fs = require('fs');
				const path = require('path');
				const sPath = path.join(__dirname, '../../sounds', `${msg.sound}.mp3`);
				if (fs.existsSync(sPath)) {
					isSound = true;
					soundFile = sPath;
				}
			}

			const options = {
				userName: msg.userName || 'Dashboard Admin',
				engine: isSound ? 'AUDIO_MP3' : (msg.engine || 'EDGE_TTS'),
				type: isSound ? 'AUDIO_MP3' : 'TTS',
				file: soundFile,
				volume: typeof msg.volume === 'number' ? msg.volume : 0.5,
				voice: msg.voice || 'th-TH-NiwatNeural',
				lang: msg.lang || 'th',
			};

			const textOrName = isSound ? msg.sound : (msg.text || 'Sound Clip');
			const result = addToQueue(guild.id, guild.name, connection, textOrName, options);
			if (process.send) {
				process.send({
					target: 'web',
					type: 'force_add_audio_queue_response',
					reqId: msg.reqId,
					success: !!result.id,
					id: result.id,
				});
			}
		}
		catch (err) {
			if (process.send) {
				process.send({
					target: 'web',
					type: 'force_add_audio_queue_response',
					reqId: msg.reqId,
					success: false,
					error: err.message,
				});
			}
		}
	}
	else if (msg.type === 'clear_all_audio_queues') {
		try {
			const { audioQueueManager } = require('./audio_queue.js');
			if (audioQueueManager && audioQueueManager.queues) {
				for (const gId of audioQueueManager.queues.keys()) {
					audioQueueManager.clearQueue(gId);
				}
			}
			if (process.send) process.send({ target: 'web', type: 'clear_all_audio_queues_response', reqId: msg.reqId, success: true });
		}
		catch (err) {
			if (process.send) process.send({ target: 'web', type: 'clear_all_audio_queues_response', reqId: msg.reqId, success: false, error: err.message });
		}
	}
	else if (msg.type === 'reload_guild_cache') {
		try {
			// The dashboard writes settings in the web process, so this process
			// never saw the write and would keep serving the cached value until
			// it expired. This is what makes a change in the UI take effect now.
			database.clearGuildVarCache();
			client.honeypots = await database.getAllHoneypots();
			client.ttsChannels = await database.getAllTtsChannels();
			client.automodConfigs = await database.getAllAutoModConfigs();
			BotLogs('SYSTEM', `${COLOR.green}Hot-reloaded honeypots, TTS channels, and Auto-Mod caches via Web Dashboard update.`);
		}
		catch (error) {
			BotLogs('SYSTEM', `${COLOR.red}Error hot-reloading cache: ${error.toString()}`);
		}
	}
	else if (msg.type === 'restart_bot') {
		void shutdownBot('Developer Web Console restart');
	}
	else if (msg.type === 'add_reaction_role_react') {
		const { guildId, channelId, messageId, emoji } = msg;
		const guild = client.guilds.cache.get(guildId);
		if (guild && channelId && messageId && emoji) {
			try {
				const channel = guild.channels.cache.get(channelId);
				if (channel && channel.isTextBased()) {
					const targetMsg = await discordCall('fetching a reaction-role message', () => channel.messages.fetch(messageId), null);
					if (targetMsg) {
						await discordCall('adding a reaction-role reaction', () => targetMsg.react(emoji), null);
						BotLogs(guild.name, `${COLOR.green}Auto-reacted ${emoji} to target message ${messageId} in #${channel.name}`);
					}
				}
			} catch (e) {
				BotLogs(guild.name, `${COLOR.yellow}Warning: Failed to auto-react to target message ${messageId}: ${e.message}`);
			}
		}
	}
});

client.on('warn', (info) => BotLogs('SYSTEM', `${COLOR.yellow}[Discord Warn] ${info}`));
client.on('error', (error) => BotLogs('SYSTEM', `${COLOR.red}[Discord Error] ${error.stack || error.toString()}`));
client.on('shardError', (error, shardId) => BotLogs('SYSTEM', `${COLOR.red}[Discord Shard ${shardId} Error] ${error.stack || error.toString()}`));

// Ordinary 429s never reached the logs before, so the only evidence of a rate
// limit problem was the eventual block. Now every one of them names the route
// that caused it, which is where you start looking when the numbers climb.
//
// This fires on the pre-emptive wait — our own bucket accounting saying "you
// have spent this route's budget, hold on". It is not the same event as a 429
// coming back from Discord, which @discordjs/rest handles without emitting
// anything; that one is caught by shouldStopForRateLimit above. Both are worth
// seeing, because these are the early warning and the block is what happens
// after they are ignored.
client.rest.on('rateLimited', (info) => {
	BotLogs('SYSTEM', `${COLOR.yellow}[Discord Rate Limit] ${info.method} ${info.route} — waiting ${info.timeToReset}ms${info.global ? ' (GLOBAL)' : ''}`);
});

client.rest.on('response', (request, response) => {
	invalidRequestDiagnostics.record(request, response);
});

// Discord counts 401, 403 and 429 responses toward a separate Cloudflare ban
// threshold. @discordjs/rest already maintains that exact ten-minute count but
// emits nothing unless asked. At 100 (1% of Discord's published hard limit), a
// small bot is unquestionably in a broken permission/token/retry loop, so stop
// the process-wide REST circuit before the shared IP is banned.
client.rest.on('invalidRequestWarning', (info) => {
	const minutes = Math.max(0, Math.ceil((Number(info.remainingTime) || 0) / 60_000));
	const routes = invalidRequestDiagnostics.summary();
	BotLogs('SYSTEM', `${COLOR.yellow}[Discord Invalid Requests] ${info.count}/${INVALID_REQUEST_STOP_THRESHOLD} in the current window (${minutes}m left).${routes ? ` Top routes: ${routes}` : ''}`);
	if (recordInvalidRequestWarning(info, discordBlock)) {
		BotLogs('SYSTEM', `${COLOR.red}Invalid Discord requests reached the safety threshold. Pausing REST before Cloudflare blocks the IP.`);
		healthLog.record({
			kind: 'invalid_requests',
			instance: INSTANCE,
			service: 'Discord Bot',
			detail: `${info.count} invalid requests in the active window${routes ? `; top routes: ${routes}` : ''}`,
		});
	}
});

// A rejected login used to be an unhandled rejection: the process died without
// saying why, index.js restarted it three seconds later, and it died again. If
// the reason was a Cloudflare block, that loop hammered Discord every three
// seconds and kept the block alive. Now the reason is logged and the exit code
// tells the supervisor whether a quick restart is safe.
client.login(process.env.BOT_TOKEN).catch(async (error) => {
	const blocked = isGlobalBlock(error);
	if (blocked) {
		BotLogs('SYSTEM', `${COLOR.red}Discord is blocking this server's IP address. NOT retrying — see DISCORD-RATE-LIMITS.md.`);
	}
	else {
		BotLogs('SYSTEM', `${COLOR.red}Discord login failed: ${COLOR.white}${error.message}`);
	}

	// Awaited on purpose, and safe to await: health-log gives up after two
	// seconds. A login failure is the one moment this process has something
	// worth saying and the least time to say it, and until now it said it only
	// to an in-memory buffer that died on the next line.
	await healthLog.record({
		kind: blocked ? 'block' : 'exit',
		instance: INSTANCE,
		service: 'Discord Bot',
		detail: `login failed: ${error && error.message ? error.message : String(error)}`,
	});

	process.exit(blocked ? BLOCK_EXIT_CODE : 1);
});
