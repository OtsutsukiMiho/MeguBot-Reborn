const express = require('express');
const session = require('express-session');
const cookieParser = require('cookie-parser');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

if (fs.existsSync('.env')) {
	require('dotenv').config();
}

const { BotLogs, COLOR, parseReactionRolesMap, getRecentLogs, addLogEntry } = require('../bot/bot_functions.js');
const database = require('../database/database.js');
const core = require('../../core/index.js');
const meguApi = require('../../adapters/http/megu-api.js');
const discordOAuth = require('../../adapters/discord/oauth.js');
const { createBotInviteUrl } = require('./bot-invite.js');
const { validBatchWindow, resolveBatchWindow, validVoiceTemplate } = require('../../core/voice-qol-settings');
const { SERVER_LANG_KEY, serverLang, storedServerLang, normalizeServerLang } = require('../../core/server-lang.js');
const { createDispatcher } = require('../../adapters/notifications/dispatcher.js');
const { createPaymentDueSweep } = require('../../adapters/notifications/payment-due.js');
const { createProjectDeadlineSweep } = require('../../adapters/notifications/project-deadlines.js');
const { createProjectChannelDispatcher } = require('../../adapters/notifications/project-channel-dispatcher.js');
const { createBlockGuard, INVALID_REQUEST_STOP_THRESHOLD } = require('../../adapters/discord/rate-limit.js');
const { createSessionStore, SESSION_ACTIVITY_WRITE_INTERVAL_MS } = require('../../adapters/http/pg-session-store.js');
const { createMutationOriginGuard } = require('../../adapters/http/mutation-origin.js');
const healthLog = require('../../adapters/health/health-log.js');

// When Cloudflare blocks our IP, every sign-in fails at the token exchange. The
// old behaviour was a bare 400 with "Failed to exchange code", which reads to a
// user as "click login again" — and each of those clicks is another round trip
// to Discord that extends the block. This remembers the block instead, so we
// stop sending anyone to Discord until it has had time to clear.
const discordBlock = createBlockGuard({
	onTrip: (seconds) => {
		BotLogs('SYSTEM', `${COLOR.red}Discord has blocked this server's IP. Pausing all Discord sign-ins for ${Math.round(seconds / 60)} minutes — see DISCORD-RATE-LIMITS.md.`);
		// The ban is on the IP, so the bot process is blocked too and does not
		// know it yet. Telling the supervisor stops it finding out the way we
		// did — by sending a request that gets refused.
		if (process.send) {
			try { process.send({ type: 'discord_block', untilMs: discordBlock.blockedUntil() }); }
			catch {}
		}
	},
});

// This process restarts on its own crashes and on every deploy, and the guard
// above lives in memory, so a restart used to clear a live block and start
// sending people to Discord again inside it. The supervisor remembers the
// deadline across restarts; ask for it before serving anything.
if (process.send) {
	try { process.send({ type: 'discord_block_query' }); }
	catch {}
}

core.setLogger((scope, message) => BotLogs(scope, message));

let config = {};
try {
	config = JSON.parse(fs.readFileSync('./config.json', 'utf8'));
}
catch {
	// Ignore
}

// Keep the adapter provider-neutral while preserving the existing config.json
// fallback used by older deployments.
if (!process.env.DISCORD_CLIENT_ID && config.clientId) process.env.DISCORD_CLIENT_ID = config.clientId;
if (!process.env.DISCORD_CLIENT_SECRET && (config.clientSecret || config.client_secret)) {
	process.env.DISCORD_CLIENT_SECRET = config.clientSecret || config.client_secret;
}

const app = express();
// Not process.env.PORT. That belongs to Next, which is the public-facing
// server; see the comment in index.js. Express is internal on a fixed port.
const PORT = process.env.EXPRESS_PORT || 3001;
const FRONTEND_URL = process.env.FRONTEND_URL || `http://localhost:${process.env.NEXT_PORT || 3000}`;

// Where Discord sends the user back to. It used to default to Express's own
// port, which is wrong in every environment: the callback is reached through
// the site, not through the internal API port. Deriving it from FRONTEND_URL
// means the one variable that names the site names it here too, and setting
// DISCORD_REDIRECT_URI is only needed when the callback genuinely lives
// somewhere else.
//
// Whatever this resolves to must also be registered in the Discord Developer
// Portal under OAuth2 → Redirects, or Discord rejects the request outright.
const OAUTH_REDIRECT_URI = process.env.DISCORD_REDIRECT_URI || `${FRONTEND_URL}/api/auth/callback`;

// Each of these fails silently and late. On a cloud host that means hearing
// about it from a user rather than from a log, so say it once at boot instead.
if (process.env.NODE_ENV === 'production') {
	const missing = [];

	if (!process.env.FRONTEND_URL) {
		missing.push(`FRONTEND_URL — everything that has to name the site from outside falls back to ${FRONTEND_URL}, which no browser can reach. The Discord login would return to ${OAUTH_REDIRECT_URI}, and payment reminder DMs go out with no link at all.`);
	}

	// The client id falls back to config.json. The secret has no fallback
	// anywhere, and an unset one is sent to Discord as the string "undefined",
	// so signing in gets all the way to the callback and only then fails.
	if (!process.env.DISCORD_CLIENT_SECRET && !config.clientSecret && !config.client_secret) {
		missing.push('DISCORD_CLIENT_SECRET — unlike the client id this has no config.json fallback. Signing in will reach Discord, come back, and fail at the token exchange with invalid_client.');
	}

	if (!process.env.SESSION_SECRET) {
		missing.push('SESSION_SECRET — a random one is generated per boot, so every restart signs everyone out, and two instances never share a session at all.');
	}

	if (!process.env.MEGU_OAUTH_CREDENTIAL_KEY) {
		missing.push('MEGU_OAUTH_CREDENTIAL_KEY — Discord refresh tokens cannot be stored, so returning users may need to reconnect Discord.');
	}

	if (!process.env.RESEND_API_KEY || !process.env.MEGU_EMAIL_FROM) {
		missing.push('RESEND_API_KEY / MEGU_EMAIL_FROM — email deliveries remain in retry state because transactional email is not configured.');
	}

	for (const line of missing) {
		BotLogs('SYSTEM', `${COLOR.red}Missing configuration: ${line}`);
	}
}

// A cloud host terminates TLS at its proxy and forwards plain HTTP, so without
// this Express believes the connection is insecure. The session cookie below is
// Secure in production, and a Secure cookie on a connection Express thinks is
// plain HTTP is silently never sent — the user completes the Discord login and
// lands back logged out, with nothing in the logs to say why.
if (process.env.NODE_ENV === 'production') {
	app.set('trust proxy', 1);
}

// One route carries an image and every other route carries a form's worth of
// fields, so the ceiling is raised for that route alone rather than globally.
// A payment slip is a photo the browser has already shrunk; the rest of the
// API has no business accepting megabytes.
//
// This has to sit above the general parser: body-parser marks a request as
// read, so whichever one runs first is the one whose limit applies, and the
// general one would reject a slip with a 413 before the router ever sees it.
const slipBody = express.json({ limit: '4mb' });
app.use((req, res, next) => (
	req.method === 'POST' && req.path.startsWith('/api/megu/') && req.path.endsWith('/slip')
		? slipBody(req, res, next)
		: next()
));

app.use(express.json({ strict: false }));
app.use(express.urlencoded({ extended: true }));

function parseAutomodConfig(raw) {
	const defaultConfig = {
		antispam_enabled: false,
		antiinvite_enabled: false,
		badwords_enabled: false,
		mention_spam_enabled: false,
		action: 'delete',
		badwords_list: [],
	};
	if (!raw) return defaultConfig;
	let parsed = raw;
	if (typeof parsed === 'string') {
		try { parsed = JSON.parse(parsed); } catch { return defaultConfig; }
	}
	if (typeof parsed === 'string') {
		try { parsed = JSON.parse(parsed); } catch { return defaultConfig; }
	}
	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
		return defaultConfig;
	}
	return { ...defaultConfig, ...parsed };
}

// Audit rows written by the bot carry a trailing `[hostname#pid.hex]` naming the
// instance that handled them, which is what `npm run bot:instances` reads to
// answer "is more than one copy of the bot running on this token?".
//
// That stamp is a diagnostic, not something a human scrolling the audit log
// wants appended to every line — and it is now on TTS, which is the highest
// volume event there is. So it comes off for display and is handed back as its
// own field, where the dashboard can show it if it ever wants to.
const INSTANCE_STAMP = /\s\[([^\]]+)\]$/;

function splitInstanceStamp(logs) {
	return (Array.isArray(logs) ? logs : []).map((row) => {
		const match = row && typeof row.details === 'string' ? INSTANCE_STAMP.exec(row.details) : null;
		if (!match) return row;
		return { ...row, details: row.details.replace(INSTANCE_STAMP, ''), instance: match[1] };
	});
}

// Express JSON Parsing Error Handler (Catches double-encoded or malformed JSON payloads)
app.use((err, req, res, next) => {
	if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
		BotLogs('SYSTEM', `Warning: Intercepted malformed JSON payload from client (${req.ip}): ${err.message}`);
		return res.status(400).json({ error: 'Malformed or double-encoded JSON request payload.' });
	}
	next();
});

app.use(cookieParser());

// Security Response Headers
app.use((req, res, next) => {
	res.setHeader('X-Content-Type-Options', 'nosniff');
	res.setHeader('X-Frame-Options', 'DENY');
	res.setHeader('X-XSS-Protection', '1; mode=block');
	res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
	next();
});

app.use(express.static(path.join(__dirname, '../../public')));



const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');

// Sessions live in Postgres, not in this process. A restart used to empty them
// and sign everyone out at once, and every one of those people signing back in
// is an OAuth round trip to Discord — a burst of traffic caused by our own
// restart, from an IP that gets banned for exactly that. See
// adapters/http/pg-session-store.js.
//
// SESSION_SECRET still matters and is still checked at boot: without it the
// cookies are signed with a fresh key each time, so the rows survive the
// restart but nobody can present a cookie that matches them.
const sessionStore = createSessionStore(session, {
	ttlMs: 24 * 60 * 60 * 1000,
	log: message => BotLogs('SYSTEM', `${COLOR.yellow}${message}`),
});

function recordDashboardTiming(res, name, started) {
	res.append('Server-Timing', name + ';dur=' + (performance.now() - started).toFixed(1));
}

app.use('/api/guilds', (req, res, next) => {
	res.locals.sessionStarted = performance.now();
	next();
});

app.use(session({
	store: sessionStore,
	secret: SESSION_SECRET,
	resave: false,
	saveUninitialized: false,
	cookie: {
		httpOnly: true,
		secure: process.env.NODE_ENV === 'production',
		sameSite: 'lax',
		maxAge: 24 * 60 * 60 * 1000,
	},
}));

// Validate public browser origin before any authenticated mutation can reach
// console handlers or the mounted account APIs. OAuth GET callbacks pass through.
app.use(createMutationOriginGuard(FRONTEND_URL));

// Session Timeout & Hijack Fingerprint Security Middleware
const IDLE_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes idle timeout
const ABSOLUTE_TIMEOUT_MS = 24 * 60 * 60 * 1000; // 24 hours absolute max duration

// An expired session lands the browser on the home page, where there is a login
// button, rather than straight into /api/auth/login. That route redirects to
// Discord, and because the app is already authorised Discord bounces back with
// a fresh code — so the old behaviour turned every timed-out background tab
// into a full OAuth round trip that nobody asked for. The logs show the first
// token exchange arriving seven seconds after a timeout, which is that.
// Sign-in has to be a deliberate click.
const EXPIRED_SESSION_LANDING = '/';

app.use((req, res, next) => {
	if (req.session && req.session.meguUserId) {
		const now = Date.now();
		const userAgent = req.headers['user-agent'] || '';
		const sessionName = req.session.account?.displayName || req.session.user?.username || req.session.meguUserId;

		// 1. Session Fingerprint Verification (User-Agent mismatch detection)
		if (req.session.userAgent && req.session.userAgent !== userAgent) {
			BotLogs('SYSTEM', `Security Warning: User-Agent mismatch for user ${sessionName}. Possible session hijacking. Terminating session.`);
			return req.session.destroy(() => {
				res.clearCookie('connect.sid');
				if (req.path.startsWith('/api/')) {
					return res.status(401).json({ error: 'Security Error: User-Agent mismatch detected. Please log in again.' });
				}
				res.redirect(EXPIRED_SESSION_LANDING);
			});
		}

		// 2. Inactivity Timeout (30 minutes of no requests)
		if (req.session.lastActivity && (now - req.session.lastActivity > IDLE_TIMEOUT_MS)) {
			BotLogs('SYSTEM', `Session Timeout: User ${sessionName} inactive for 30+ minutes. Session terminated.`);
			return req.session.destroy(() => {
				res.clearCookie('connect.sid');
				if (req.path.startsWith('/api/')) {
					return res.status(401).json({ error: 'Session Expired: Logged out due to 30 minutes of inactivity.' });
				}
				res.redirect(EXPIRED_SESSION_LANDING);
			});
		}

		// 3. Absolute Session Lifetime Timeout (24 hours)
		if (req.session.loginTimestamp && (now - req.session.loginTimestamp > ABSOLUTE_TIMEOUT_MS)) {
			BotLogs('SYSTEM', `Session Timeout: User ${sessionName} reached max 24h lifetime limit.`);
			return req.session.destroy(() => {
				res.clearCookie('connect.sid');
				if (req.path.startsWith('/api/')) {
					return res.status(401).json({ error: 'Session Expired: Maximum session lifetime reached (24h). Please log in again.' });
				}
				res.redirect(EXPIRED_SESSION_LANDING);
			});
		}

		// Persist activity at most once a minute; idle expiry can be <60s early.
		if (!req.session.lastActivity || now - req.session.lastActivity >= SESSION_ACTIVITY_WRITE_INTERVAL_MS) {
			req.session.lastActivity = now;
		}
	}
	next();
});

const pendingIpcRequests = new Map();

process.on('message', (msg) => {
	if (!msg) return;
	if (msg.type === 'shutdown') {
		void shutdownWeb(msg.reason || 'Supervisor shutdown');
		return;
	}
	if (msg.type === 'discord_block') {
		if (discordBlock.adopt(msg.untilMs)) {
			BotLogs('SYSTEM', `${COLOR.yellow}Discord is blocking this server's IP (reported elsewhere). Sign-ins are paused for ${Math.round(discordBlock.retryAfterSeconds() / 60)} minutes.`);
		}
	}
	else if (msg.type === 'clear_discord_block') {
		discordBlock.clear();
		BotLogs('SYSTEM', `${COLOR.green}Discord rate-limit block guard reset via Supervisor.`);
	}
	else if (msg.type === 'log_entry' && msg.log) {
		addLogEntry(msg.log);
	}
	else if (msg.reqId && pendingIpcRequests.has(msg.reqId)) {
		const { resolve } = pendingIpcRequests.get(msg.reqId);
		pendingIpcRequests.delete(msg.reqId);
		resolve(msg);
	}
});

function sendIpcRequest(payload, timeoutMs = 3000) {
	return new Promise((resolve) => {
		const reqId = Date.now().toString(36) + Math.random().toString(36).substring(2);
		const timeout = setTimeout(() => {
			pendingIpcRequests.delete(reqId);
			resolve(null);
		}, timeoutMs);

		pendingIpcRequests.set(reqId, {
			resolve: (data) => {
				clearTimeout(timeout);
				resolve(data);
			},
		});

		if (process.send) {
			process.send({ ...payload, target: 'bot', reqId });
		}
		else {
			clearTimeout(timeout);
			pendingIpcRequests.delete(reqId);
			resolve(null);
		}
	});
}

async function listManagedDiscordGuildsForTeams(session, { managedOnly = true } = {}) {
	const verifiedAt = Number(session?.discordGuildsVerifiedAt || 0);
	if (!session?.meguUserId) return { available: false, guilds: [] };
	if (!session.adminGuilds || !session.allGuilds || Date.now() - verifiedAt > RESTORE_COOLDOWN_MS) {
		await restoreDiscordConnection(session.meguUserId, session);
	}
	const source = managedOnly ? session.adminGuilds : session.allGuilds;
	const guilds = Array.isArray(source) ? source : [];
	if (session.discordReconnectRequired || Date.now() - Number(session.discordGuildsVerifiedAt || 0) > RESTORE_COOLDOWN_MS) return { available: false, guilds: [] };
	const ipcRes = await sendIpcRequest({ type: 'check_guilds_presence', guildIds: guilds.map(guild => String(guild.id)) }, 8000);
	if (!ipcRes) return { available: false, guilds: [] };
	return {
		available: true,
		guilds: guilds.filter(guild => ipcRes.presence?.[String(guild.id)]).map(guild => ({
			id: String(guild.id), name: guild.name, icon: guild.icon || ipcRes.guildInfo?.[String(guild.id)]?.icon || null,
			owner: Boolean(guild.owner),
		})),
	};
}

// The language Megu posts in for one server: the choice stored from the
// dashboard or /megu-language, and otherwise the server's own Discord locale.
// That locale lives only in the bot's guild cache, so it is asked over IPC and
// remembered here for a while; a link preview fetched by every crawler that
// sees a pasted bill must not turn into a stream of IPC round trips.
const GUILD_LOCALE_TTL_MS = 10 * 60 * 1000;
const guildLocaleCache = new Map();

async function guildPreferredLocale(guildId) {
	const hit = guildLocaleCache.get(guildId);
	if (hit && Date.now() - hit.at < GUILD_LOCALE_TTL_MS) return hit.locale;
	const response = await sendIpcRequest({ type: 'get_guild_locale', guildId }, 2000);
	const locale = response?.preferredLocale || null;
	// A bot that did not answer is not cached, so the next read asks again.
	if (response) guildLocaleCache.set(guildId, { locale, at: Date.now() });
	return locale;
}

async function serverLangFor(guildId) {
	if (!/^\d{17,20}$/.test(String(guildId || ''))) return serverLang();
	const stored = await database.getGuildVar(String(guildId), SERVER_LANG_KEY);
	if (storedServerLang(stored)) return serverLang({ stored });
	return serverLang({ preferredLocale: await guildPreferredLocale(String(guildId)) });
}

app.use('/api/megu', meguApi.router({
	serverLang: serverLangFor,
	botPresence: async (guildIds) => {
		const ipcRes = await sendIpcRequest({ type: 'check_guilds_presence', guildIds });
		const presence = (ipcRes && ipcRes.presence) ? ipcRes.presence : {};
		return Object.keys(presence).filter(id => presence[id]);
	},
	notifyPayment: async ({ recipients, message }) => {
		await sendIpcRequest({ type: 'payment_notice', recipients, message });
	},
	validateProjectChannel: async ({ guildId, channelId }) => {
		const response = await sendIpcRequest({ type: 'validate_project_channel', guildId, channelId }, 8000);
		return response ? { valid: response.valid === true, name: response.name || null } : null;
	},
	listManagedDiscordGuilds: listManagedDiscordGuildsForTeams,
	listWorkspaceDiscordGuilds: session => listManagedDiscordGuildsForTeams(session, { managedOnly: false }),
	verifyCompanyGuildOwner: async (userId, guildId) => {
		const identity = await core.db.query("SELECT provider_uid FROM identities WHERE user_id=$1 AND provider='discord'", [userId]);
		if (!identity.rowCount) return { available: true, userId, guildId, isOwner: false, botPresent: false };
		const response = await sendIpcRequest({ type: 'verify_company_guild_owner', guildId, discordUserId: identity.rows[0].provider_uid }, 8000);
		if (!response?.success) return { available: false };
		return { ...response.verification, userId };
	},
	verifyCompanyGuildMember: async (userId, guildId, { management = false } = {}) => {
		const identity = await core.db.query("SELECT provider_uid FROM identities WHERE user_id=$1 AND provider='discord'", [userId]);
		if (!identity.rowCount) return { available: true,userId,guildId,isMember: false };
		const response = await sendIpcRequest({ type: 'verify_company_guild_member',guildId,discordUserId: identity.rows[0].provider_uid,verifyPermissions: management },8000);
		return response?.success ? { ...response.verification,userId,discordUserId: identity.rows[0].provider_uid } : { available: false };
	},
	listDiscordGuildCandidates: async ({ guildId, query, roleId, roleIds, limit, offset }) => {
		const response = await sendIpcRequest({ type: 'get_team_guild_roster', guildId, query, roleId, roleIds, limit, offset }, 8000);
		return response?.success ? {
			guildId: response.guildId, partial: true,
			available: true, members: response.members || [], roles: response.roles || [],
			total: Number(response.total || 0), nextOffset: response.nextOffset ?? null,
		} : { available: false, members: [], roles: [] };
	},
	listDiscordGuildRoles: async guildId => {
		const response = await sendIpcRequest({ type: 'get_team_guild_roles', guildId }, 8000);
		return response?.success ? { available: true, guildId: response.guildId, roles: response.roles } : { available: false };
	},
	getRoleSyncCapabilities: async () => {
		const response = await sendIpcRequest({ type: 'get_team_role_sync_capabilities' }, 8000);
		return response?.success ? response.capability : { available: false, reason: 'capability_verification_unavailable' };
	},
	// The bot's channel notice already checks the channel, the block guard and
	// mentions; a bill summary is one more message of the same shape.
	// A change made here that the bill's Discord card shows (the payee).
	refreshBillCard: async (code) => {
		const response = await sendIpcRequest({ type: 'bill_card_refresh', code }, 10_000);
		return response?.refreshed === true;
	},
	// One DM from the organiser's reminder panel, for a roster row with no account.
	sendDiscordDm: async ({ discordUid, message, cta, defer, rsvp }) => {
		const reply = await sendIpcRequest({ type: 'payment_notice', recipients: [discordUid], message, cta, defer, rsvp }, 10_000);
		if (!reply) return { delivered: false, blocked: true, closed: false };
		return { delivered: reply.delivered > 0, blocked: Boolean(reply.blocked), closed: reply.outcome === 'permanent_refusal' };
	},
	postChannelNotice: async ({ guildId, channelId, message, cta, privateOnly = false }) => {
		const response = await sendIpcRequest({ type: 'project_channel_notice', guildId, channelId, message, cta, privateOnly }, 10_000);
		return { delivered: response?.delivered === true, notPrivate: response?.notPrivate === true };
	},
}));

const notificationDispatcher = createDispatcher({
	// Throwing here is what leaves the delivery pending, so the dispatcher's
	// exponential backoff picks it up later instead of the row being marked
	// sent for a message nobody received. Only transient failures qualify: a
	// bot that is blocked or not running will succeed later, whereas a member
	// with DMs closed will not, and retrying that one eight times is eight
	// pointless requests.
	sendDiscord: sendDiscordNotice,
	log: message => BotLogs('Megu', message),
});
const notificationTimer = setInterval(() => notificationDispatcher.drain().catch(error => BotLogs('Megu', `Notification dispatcher failed: ${error.message}`)), 15_000);
notificationTimer.unref();

let projectChannelTimer = null;
if (process.env.MEGU_PROJECTS_ENABLED !== '0') {
	const projectChannelDispatcher = createProjectChannelDispatcher({
		sendChannel: async ({ guildId, channelId, message, cta }) => {
			const response = await sendIpcRequest({ type: 'project_channel_notice', guildId, channelId, message, cta }, 10_000);
			if (!response?.delivered) throw new Error(response?.error || 'Project channel did not accept the message');
		},
		log: message => BotLogs('Megu', message),
	});
	projectChannelTimer = setInterval(() => projectChannelDispatcher.drain().catch(error => BotLogs('Megu', `Project channel dispatcher failed: ${error.message}`)), 15_000);
	projectChannelTimer.unref();
}

async function sendDiscordNotice({ recipients, message, cta = null, defer = null, rsvp = null, workflowDelivery = null }) {
	// Longer than the default: opening a DM and sending it is two round
	// trips to Discord, and timing out at three seconds would report a
	// delivery as failed while it was still on its way.
	const reply = await sendIpcRequest({ type: 'payment_notice', recipients, message, cta, defer, rsvp,
		...(workflowDelivery ? { workflowDelivery } : {}) }, 10_000);
	return require('../../adapters/notifications/discord-delivery').assertDelivered(reply);
}

// The deadline sweep. It reads Postgres every five minutes and writes into the
// outbox above; the only thing here that reaches Discord is the dispatcher, on
// deliveries that already exist. A roster row that came from Discord and never
// became a Megu account has no outbox row to hold a channel preference, so it
// is DMed straight through the same guarded path.
const paymentDueSweep = createPaymentDueSweep({
	baseUrl: process.env.FRONTEND_URL || '',
	sendDiscord: sendDiscordNotice,
	serverLang: serverLangFor,
	// A monthly bill started with /sub posts its due-day summary back in the
	// private thread it lives in, through the same guarded channel notice. The
	// summary lists who owes what, so an ordinary channel is refused; an older
	// bill tied to one is recorded as done and gets its reminders by DM only.
	postChannel: async ({ guildId, channelId, message, cta, defer }) => {
		const response = await sendIpcRequest({ type: 'project_channel_notice', guildId, channelId, message, cta, defer, privateOnly: true }, 10_000);
		if (!response) return { delivered: false, blocked: true, error: 'The bot process did not answer' };
		return { delivered: Boolean(response.delivered), blocked: /block/i.test(String(response.error || '')), error: response.error || null };
	},
	log: message => BotLogs('Megu', message),
});
const stopPaymentDueSweep = paymentDueSweep.start({
	intervalMs: Number(process.env.MEGU_PAYMENT_DUE_INTERVAL_MS) || undefined,
});

let stopProjectDeadlineSweep = null;
if (process.env.MEGU_PROJECTS_ENABLED !== '0') {
	const projectDeadlineSweep = createProjectDeadlineSweep({
		baseUrl: process.env.FRONTEND_URL || '',
		log: message => BotLogs('Megu', message),
	});
	stopProjectDeadlineSweep = projectDeadlineSweep.start({
		intervalMs: Number(process.env.MEGU_PROJECT_DEADLINE_INTERVAL_MS) || undefined,
	});
}

// The guild list normally enters the session at Discord sign-in. Older sessions
// and sessions created before the Discord-only migration may not carry it, so
// the console can restore the list on demand from the stored refresh token.
//
// It asks at most once every RESTORE_COOLDOWN_MS per session. The credential
// can be permanently unusable (linked before MEGU_OAUTH_CREDENTIAL_KEY existed,
// refresh token revoked), and this runs on every visit to the console — three
// Discord calls per page load into a dead credential is precisely the steady,
// pointless load rule 1 of DISCORD-RATE-LIMITS.md is about. restoreDiscordConnection
// asks the block guard itself and reports failures to it.
const RESTORE_COOLDOWN_MS = 5 * 60 * 1000;

async function ensureDiscordGuilds(session) {
	if (!session?.meguUserId || (session.adminGuilds && session.allGuilds)) return;
	const last = session.discordRestoreAttemptedAt || 0;
	if (Date.now() - last < RESTORE_COOLDOWN_MS) return;
	session.discordRestoreAttemptedAt = Date.now();
	await restoreDiscordConnection(session.meguUserId, session);
}

// Which of the three reasons the console is closed. They need different
// buttons: a sign-in, a Discord link, and a reconnect are three different
// journeys, and only one of them was ever offered.
async function discordConsoleDenial(session) {
	// Guild lists support discovery only. Route guards verify current authority.
	if (session?.adminGuilds || session?.allGuilds) return null;

	if (!session?.meguUserId) {
		return { status: 401, body: { error: 'Sign in to see your servers.', reason: 'signed-out' } };
	}

	let linked = false;
	try {
		const identities = await core.users.getIdentities(session.meguUserId);
		linked = identities.some(identity => identity.provider === 'discord');
	}
	catch (error) {
		BotLogs('Web', `Could not read identities for ${session.meguUserId}: ${error.message}`);
	}

	return linked
		? { status: 401, body: { error: 'Megu could not reach Discord with your linked account. Connect Discord again.', reason: 'discord-reconnect' } }
		: { status: 401, body: { error: 'This is the Discord bot console. Connect Discord to use it.', reason: 'discord-not-linked' } };
}

// Each check is three Discord REST calls. Polled read-only screens opt into
// `cacheMs` so a tab refreshing every few seconds does not become a steady
// stream of requests against Discord; everything else re-verifies every time.
function requireConsoleGuild(permission, { cacheMs = 0 } = {}) {
	const granted = new Map();
	return async (req, res, next) => {
		const actorId = req.session?.user?.id;
		if (!actorId) return res.status(401).json({ error: 'Unauthorized. Please log in with Discord.' });
		const { guildId } = req.params;
		if (typeof guildId !== 'string' || !/^\d{17,20}$/.test(guildId)) return res.status(400).json({ error: 'Invalid server ID format.' });
		const cacheKey = `${guildId}:${actorId}`;
		const cached = cacheMs ? granted.get(cacheKey) : null;
		if (cached && cached.expires > Date.now()) {
			req.actorDiscordId = actorId;
			req.guildAccess = cached.access;
			return next();
		}
		try {
			const started = performance.now();
			const response = await sendIpcRequest({ type: 'verify_console_authority', guildId, actorId, permission }, 8000);
			recordDashboardTiming(res, 'authority', started);
			if (!response?.success) {
				granted.delete(cacheKey);
				return res.status(response?.status || 503).json({ error: response?.error || 'Discord authority could not be verified.' });
			}
			if (cacheMs) {
				if (granted.size >= 1000) granted.clear();
				granted.set(cacheKey, { access: response.access, expires: Date.now() + cacheMs });
			}
			req.actorDiscordId = actorId;
			req.guildAccess = response.access;
			return next();
		} catch {
			return res.status(503).json({ error: 'Discord authority could not be verified.' });
		}
	};
}

const requireAdminGuild = requireConsoleGuild('manage');
const requireGuildAccess = requireConsoleGuild('member');
const requireRoleGuild = requireConsoleGuild('roles');
// Read-only routes the Audio Queue tab polls. Losing Manage Server takes up to
// 30 seconds to apply here; actions on the queue still re-verify every time.
const requireAdminGuildPolled = requireConsoleGuild('manage', { cacheMs: 30_000 });

async function verifyConsoleRoles(req, res, roleIds) {
	const response = await sendIpcRequest({ type: 'verify_console_roles', guildId: req.params.guildId, actorId: req.actorDiscordId, roleIds }, 8000);
	if (!response?.success) {
		res.status(response?.status || 503).json({ error: response?.error || 'Role authority could not be verified.' });
		return false;
	}
	return true;
}

app.get(['/health', '/api/health'], (req, res) => {
	res.status(200).send('OK');
});

app.get('/api/health-stats', async (req, res) => {
	let version = '1.0.0';
	try {
		const cfg = JSON.parse(fs.readFileSync('./config.json', 'utf8'));
		version = cfg.version || '1.0.0';
	}
	catch {}

	let botStats = null;

	// 1. Try Live IPC Request to Bot Process
	try {
		const ipcRes = await sendIpcRequest({ type: 'get_bot_stats' }, 1500);
		if (ipcRes && ipcRes.success && ipcRes.stats) {
			botStats = {
				status: 'online',
				ping: ipcRes.stats.pingMs || 0,
				readyTimestamp: ipcRes.stats.readyTimestamp || Date.now(),
				memory: { rss: `${ipcRes.stats.memoryRssMB || 0} MB` },
				version,
			};
		}
	}
	catch {}

	// 2. Multi-Path Fallback for bot-stats.json
	if (!botStats) {
		const candidatePaths = [
			path.join(process.cwd(), 'bot-stats.json'),
			path.join(__dirname, '../../bot-stats.json'),
			path.join(__dirname, '../bot-stats.json'),
			path.join(__dirname, 'bot-stats.json'),
		];

		for (const statsPath of candidatePaths) {
			if (fs.existsSync(statsPath)) {
				try {
					const rawData = fs.readFileSync(statsPath, 'utf8');
					const parsed = JSON.parse(rawData);
					if (parsed && parsed.timestamp && (Date.now() - parsed.timestamp < 15000)) {
						botStats = parsed;
						break;
					}
				}
				catch {}
			}
		}
	}

	const memoryUsage = process.memoryUsage();
	const rssMB = `${(memoryUsage.rss / 1024 / 1024).toFixed(1)} MB`;

	if (botStats) {
		return res.json({
			status: botStats.status || 'online',
			uptime: botStats.uptime || 0,
			readyTimestamp: botStats.readyTimestamp || Date.now(),
			ping: botStats.ping !== undefined ? botStats.ping : 0,
			version: botStats.version || version,
			nodeVersion: process.version,
			platform: process.platform,
			memory: {
				rss: botStats.memory?.rss || rssMB,
				heapUsed: botStats.memory?.heapUsed || '-',
			},
		});
	}

	// 3. Fallback to Express Web Process Telemetry
	res.json({
		status: 'online',
		uptime: Math.floor(process.uptime() * 1000),
		readyTimestamp: Date.now() - Math.floor(process.uptime() * 1000),
		ping: 1,
		version: version,
		nodeVersion: process.version,
		platform: process.platform,
		memory: {
			rss: rssMB,
			heapUsed: `${(memoryUsage.heapUsed / 1024 / 1024).toFixed(1)} MB`,
		},
	});
});

app.post('/api/ping', (req, res) => {
	BotLogs('SYSTEM', 'Manual Ping Triggered from Web Client! Forwarding to Bot Process...');
	if (process.send) {
		process.send({ type: 'ping_bot' });
		res.json({ success: true, message: 'Ping command sent to bot process successfully.' });
	}
	else {
		res.status(500).json({ success: false, message: 'No IPC channel with main process.' });
	}
});

// Shown instead of sending anyone to Discord while we are blocked. It has no
// retry button on purpose: the whole point is that clicking again is what makes
// the outage last longer.
function sendBlockedPage(res) {
	const minutes = Math.max(1, Math.ceil(discordBlock.retryAfterSeconds() / 60));
	res.status(503).set('Retry-After', String(discordBlock.retryAfterSeconds())).send(`
		<!DOCTYPE html>
		<html>
		<head>
			<title>Discord is unavailable - Megu</title>
			<link href="https://fonts.googleapis.com/css2?family=Outfit:wght@400;600;700&display=swap" rel="stylesheet">
			<style>
				body { background: #030712; color: #f3f4f6; font-family: 'Outfit', sans-serif; display: flex; justify-content: center; align-items: center; min-height: 100vh; margin: 0; padding: 1.5rem; }
				.card { background: rgba(17, 24, 39, 0.85); border: 1px solid rgba(255,255,255,0.1); border-radius: 20px; padding: 2.5rem; max-width: 500px; text-align: center; box-shadow: 0 25px 50px -12px rgba(0,0,0,0.5); }
				h2 { color: #fbbf24; font-size: 1.5rem; margin-top: 0; }
				p { color: #9ca3af; line-height: 1.6; }
			</style>
		</head>
		<body>
			<div class="card">
				<h2>⏳ Discord is rate limiting us</h2>
				<p>Discord is temporarily refusing requests from this server, so signing in cannot work right now. Nothing is wrong with your account.</p>
				<p><strong>Please try again in about ${minutes} minute${minutes === 1 ? '' : 's'}.</strong> Reloading now will only make it last longer.</p>
			</div>
		</body>
		</html>
	`);
}

/**
 * Record the first web-side refusal durably before returning the quiet page.
 * A normal OAuth 429 is route-scoped, so it pauses sign-ins for Discord's own
 * Retry-After without broadcasting a false global outage to the bot.
 */
function recordDiscordBlock(value, context) {
	const tripped = discordBlock.record(value);
	if (tripped) {
		healthLog.record({
			kind: 'block',
			service: 'Web OAuth',
			detail: `${context}: ${value && value.message ? value.message : String(value)}`,
		});
		return true;
	}

	if (Number(value?.status) === 429) {
		const retryMs = Math.min(Math.max(Number(value.retryAfterMs) || 60_000, 1_000), 15 * 60_000);
		if (!discordBlock.blocked() && discordBlock.adopt(Date.now() + retryMs)) {
			healthLog.record({
				kind: 'invalid_requests',
				service: 'Web OAuth',
				detail: `${context}: Discord returned 429; sign-ins paused for ${Math.ceil(retryMs / 1000)} seconds`,
			});
		}
		return true;
	}

	return false;
}

function manageableGuilds(guilds) {
	return (Array.isArray(guilds) ? guilds : []).filter(guild => {
		if (guild.owner) return true;
		const permissions = BigInt(guild.permissions || '0');
		return (permissions & 0x8n) === 0x8n || (permissions & 0x20n) === 0x20n;
	});
}

function setDiscordSession(sessionObject, user, guilds) {
	sessionObject.user = {
		id: user.id, username: user.username, discriminator: user.discriminator,
		global_name: user.global_name || user.username, avatar: user.avatar,
	};
	sessionObject.discordUser = sessionObject.user;
	sessionObject.allGuilds = (Array.isArray(guilds) ? guilds : []).map(g => ({
		id: g.id,
		name: g.name,
		icon: g.icon,
		banner: g.banner,
		splash: g.splash,
		owner: g.owner,
		permissions: g.permissions,
	}));
	sessionObject.adminGuilds = manageableGuilds(guilds).map(g => ({
		id: g.id, name: g.name, icon: g.icon, banner: g.banner, splash: g.splash,
		owner: g.owner, permissions: g.permissions,
	}));
	sessionObject.discordGuildsVerifiedAt = Date.now();
}

async function restoreDiscordConnection(userId, sessionObject) {
	const stored = await core.oauthCredentials.get(userId, 'discord');
	if (!stored?.credential) {
		sessionObject.discordReconnectRequired = true;
		return;
	}
	// Three Discord calls live below (refresh, profile, guild list). Running
	// them while blocked adds traffic and ends in the same place anyway, and
	// the failure would be reported to the user as "reconnect your Discord" —
	// an invitation to click, which is another round trip into the block.
	if (discordBlock.blocked()) {
		sessionObject.discordReconnectRequired = true;
		return;
	}
	try {
		let token = stored.credential;
		if (!stored.expiresAt || new Date(stored.expiresAt).getTime() <= Date.now() + 60_000) {
			const refreshed = await discordOAuth.refreshToken(token.refreshToken);
			token = { accessToken: refreshed.access_token, refreshToken: refreshed.refresh_token || token.refreshToken };
			await core.oauthCredentials.save(userId, 'discord', token, new Date(Date.now() + Number(refreshed.expires_in || 0) * 1000));
		}
		const [user, guilds] = await Promise.all([
			discordOAuth.fetchMe(token.accessToken),
			discordOAuth.fetchMyGuilds(token.accessToken),
		]);
		setDiscordSession(sessionObject, user, guilds);
		sessionObject.discordReconnectRequired = false;
	}
	catch (error) {
		BotLogs('SYSTEM', `Linked Discord credential needs reconnection: ${error.message}`);
		// This catch used to swallow a Cloudflare block whole: the guard never
		// saw it, so the next sign-in went straight back to Discord.
		recordDiscordBlock(error, 'restoring a linked Discord credential');
		sessionObject.discordReconnectRequired = true;
	}
}

function beginDiscordOAuth(intent) {
	return (req, res) => {
		if (intent === 'link' && !req.session?.meguUserId) return res.redirect('/');
		if (discordBlock.blocked()) return sendBlockedPage(res);
		const state = crypto.randomBytes(24).toString('hex');
		req.session.oauth2Request = {
			provider: 'discord', intent, state,
			linkingUserId: intent === 'link' ? req.session.meguUserId : null,
			returnTo: safeInternalReturn(req.query.returnTo),
			createdAt: Date.now(),
		};
		req.session.save(error => {
			if (error) return res.status(500).send('Could not start sign-in.');
			res.redirect(discordOAuth.authorizeUrl({ state, port: process.env.NEXT_PORT || 3000 }));
		});
	};
}

app.get(['/api/auth/login', '/api/auth/discord'], beginDiscordOAuth('login'));

// "Add Megu to Discord" on the landing pages. Discord's own page asks which
// server, so nobody has to sign in to Megu first. Only a redirect: nothing is
// asked of Discord's API here, and it happens only on a click.
app.get('/api/invite', (req, res) => {
	const clientId = process.env.DISCORD_CLIENT_ID || config.clientId;
	if (!clientId) return res.redirect('/servers');
	res.redirect(createBotInviteUrl(clientId));
});
app.get('/api/auth/discord/link', beginDiscordOAuth('link'));

// ── signing in without OAuth, on a scratch workspace ────────────────────────
//
// A cloud environment has no Discord client secret — and should not,
// because the box those go in is visible to anyone with access to it. Without
// one, every owner surface is unreachable and half the product cannot be looked
// at. This route closes that gap and nothing else: `scripts/dev-login.js` writes
// a session row and prints a link, and opening the link adopts that row.
//
// It is a route that grants an account without proof, so it is gated four ways
// and mounts only when all of them hold. The environment flag is the important
// one: absent — which is every real deployment — the route does not exist at
// all, and the check runs once at boot rather than per request, so it cannot be
// switched on by anything arriving over the wire.
if (process.env.MEGU_DEV_LOGIN === '1'
	&& process.env.NODE_ENV !== 'production'
	&& isLocalDatabase()) {
	BotLogs('SYSTEM', `${COLOR.yellow}MEGU_DEV_LOGIN is on: /api/auth/dev-login can sign in without OAuth. Never set this in production.`);

	app.get('/api/auth/dev-login', async (req, res) => {
		const sid = String(req.query.sid || '');
		if (!/^[a-f0-9]{36}$/.test(sid)) return res.status(400).send('Bad dev-login token.');

		try {
			// One use. The row is consumed here, so a link that leaks after the
			// fact is a link that no longer works.
			const row = await core.db.query(
				'DELETE FROM web_sessions WHERE sid = $1 AND expires_at > now() RETURNING data',
				[sid],
			);
			const userId = row.rows[0]?.data?.meguUserId;
			if (!userId) return res.status(410).send('That dev-login link has expired or was already used.');

			// express-session mints and signs the real cookie, so nothing here
			// hand-rolls crypto or has to match the server's secret.
			req.session.meguUserId = userId;
			req.session.loginTimestamp = Date.now();
			req.session.lastActivity = Date.now();
			req.session.save(() => res.redirect('/'));
		}
		catch (error) {
			BotLogs('SYSTEM', `${COLOR.red}dev-login failed: ${error.message}`);
			res.status(500).send('dev-login failed.');
		}
	});
}

/** Whether the database this process talks to is a local, disposable one. */
function isLocalDatabase() {
	const raw = process.env.MEGU_DATABASE_URL || process.env.DATABASE_URL || '';
	try {
		return ['localhost', '127.0.0.1', 'host.docker.internal', 'megu-db'].includes(new URL(raw).hostname);
	}
	catch {
		return false;
	}
}

async function finishDiscordOAuth(req, res) {
	const request = req.session?.oauth2Request;
	const { code, state } = req.query;
	if (!request || request.provider !== 'discord' || !['login', 'link'].includes(request.intent) || typeof state !== 'string' || !state || state !== request.state || !Number.isFinite(request.createdAt) || request.createdAt > Date.now() || Date.now() - request.createdAt >= 10 * 60 * 1000) {
		return res.status(403).send('This sign-in request expired. Start again from Megu.');
	}
	// Request-local snapshots are not a replay boundary. Consume in the shared
	// store before exchange; its durable claim also survives stale session saves.
	try {
		if (!req.sessionID || typeof req.sessionStore?.consumeOAuthRequest !== 'function'
			|| !await req.sessionStore.consumeOAuthRequest(req.sessionID, request)) {
			return res.status(403).send('This sign-in request expired. Start again from Megu.');
		}
	}
	catch (error) {
		BotLogs('SYSTEM', `OAuth request consumption failed: ${error.message}`);
		return res.status(503).send('Could not verify this sign-in request. Start again from Megu.');
	}
	delete req.session.oauth2Request;
	if (!code) return res.status(400).send('Missing authorization code.');
	if (request.intent === 'link' && request.linkingUserId !== req.session.meguUserId) {
		return res.status(403).send('The signed-in account changed while linking.');
	}

	try {
		if (discordBlock.blocked()) return sendBlockedPage(res);
		const tokenData = await discordOAuth.exchangeCode(code, process.env.NEXT_PORT || 3000);
		const user = await discordOAuth.fetchMe(tokenData.access_token);
		const guilds = await discordOAuth.fetchMyGuilds(tokenData.access_token);
		const identityProfile = discordOAuth.toIdentityProfile(user);
		const discordData = { user, guilds };
		const provider = 'discord';

		let account;
		if (request.intent === 'link') {
			const result = await core.users.linkIdentity(request.linkingUserId, identityProfile);

			// The identity belongs to a Megu account of their own. Both sides are
			// already proven at this point — the session proves the first account,
			// and the OAuth round trip that just finished proves the second — so
			// the merge screen is a page with a button on it, not another trip to
			// the provider. Sending them back through Discord to "confirm" would
			// be a redirect into /api/auth/*, which is rule 4 of
			// DISCORD-RATE-LIMITS.md and the thing that turned a rate limit into
			// an afternoon.
			if (result.reason === 'claimed-by-another-user') {
				const other = await core.users.findByIdentity(provider, identityProfile.providerUid);
				if (other && other.id !== request.linkingUserId) {
					req.session.mergeTicket = {
						signedInUserId: request.linkingUserId,
						otherUserId: other.id,
						provider,
						providerUid: String(identityProfile.providerUid),
						createdAt: Date.now(),
					};
					return req.session.save(error => (error
						? res.redirect(`/account?link=conflict&provider=${provider}`)
						: res.redirect(`/account/merge?provider=${provider}`)));
				}
			}

			// A different account on the *same* provider is not a merge candidate:
			// one Megu account holds at most one identity per provider, so there
			// is nothing to combine. Unlink the one that is there first.
			if (['claimed-by-another-user', 'provider-already-linked'].includes(result.reason)) {
				return res.redirect(`/account?link=conflict&provider=${provider}`);
			}
			account = await core.users.getUser(request.linkingUserId);
		}
		else {
			account = (await core.users.loginWithIdentity(identityProfile)).user;
			await core.users.claimParticipants(account.id, { deviceToken: deviceTokenFrom(req) });
		}

		if (tokenData.refresh_token) {
			const stored = await core.oauthCredentials.save(account.id, 'discord', {
				accessToken: tokenData.access_token,
				refreshToken: tokenData.refresh_token,
			}, new Date(Date.now() + Number(tokenData.expires_in || 0) * 1000));
			if (!stored.stored) BotLogs('SYSTEM', 'Discord refresh credential was not stored because MEGU_OAUTH_CREDENTIAL_KEY is missing.');
		}

		const establish = async () => {
			req.session.meguUserId = account.id;
			req.session.account = { id: account.id, displayName: account.displayName, avatarUrl: account.avatarUrl, loginProvider: provider };
			req.session.identity = identityProfile;
			setDiscordSession(req.session, discordData.user, discordData.guilds);
			req.session.userAgent = req.headers['user-agent'] || '';
			req.session.loginTimestamp = req.session.loginTimestamp || Date.now();
			req.session.lastActivity = Date.now();
			req.session.save(() => res.redirect(request.intent === 'link'
				? `/account?link=success&provider=${provider}`
				: (request.returnTo || '/')));
		};

		if (request.intent === 'login') {
			return req.session.regenerate(error => {
				if (error) return res.status(500).send('Could not create a secure session.');
				establish().catch(nextError => res.status(500).send(nextError.message));
			});
		}
		return establish();
	}
	catch (error) {
		BotLogs('SYSTEM', `discord OAuth callback error: ${error.message}`);
		if (recordDiscordBlock(error, 'finishing Discord OAuth')) return sendBlockedPage(res);
		return res.status(500).send('Could not complete Discord sign-in.');
	}
}

app.get(['/api/auth/callback', '/api/auth/discord/callback'], finishDiscordOAuth);

app.get('/api/auth/me', async (req, res) => {
	// Navbar hint only; developer routes still check through requireDeveloper.
	const developerHint = req.query.nav === '1' ? navDeveloperHint(req) : undefined;
	if (!req.session?.meguUserId) return res.json({ loggedIn: false, user: null, isDeveloper: await developerHint });
	const [firstUser, isDeveloper] = await Promise.all([core.users.getUser(req.session.meguUserId), developerHint]);
	let user = firstUser;

	// The row can be gone because this session was open on another device while
	// the account was merged somewhere else. That is not an expired session —
	// the account still exists, under the id that absorbed it.
	if (!user) {
		const resolved = await core.accountMerge.resolveUserId(req.session.meguUserId);
		if (resolved && resolved !== req.session.meguUserId) {
			user = await core.users.getUser(resolved);
			if (user) {
				req.session.meguUserId = user.id;
				if (req.session.account) req.session.account.id = user.id;
			}
		}
	}
	if (!user) return res.json({ loggedIn: false, user: null, isDeveloper });
	res.json({ loggedIn: true, user, isDeveloper });
});

// How long a proven pair of identities stays mergeable. Short, because the
// ticket is the standing proof that this browser controls both accounts, and
// long enough to read a screen that lists what is about to move.
const MERGE_TICKET_TTL_MS = 10 * 60 * 1000;

function readMergeTicket(req) {
	const ticket = req.session?.mergeTicket;
	if (!ticket) return { ticket: null, reason: 'no_merge_pending' };
	if (Date.now() - ticket.createdAt > MERGE_TICKET_TTL_MS) return { ticket: null, reason: 'merge_request_expired' };
	// The proof is "this session, plus that OAuth round trip". If the session
	// has since become a different account, the pair is no longer proven.
	if (ticket.signedInUserId !== req.session.meguUserId) return { ticket: null, reason: 'account_changed' };
	return { ticket, reason: null };
}

app.get('/api/account/merge', async (req, res) => {
	const { ticket, reason } = readMergeTicket(req);
	if (!ticket) return res.status(409).json({ error: reason });
	try {
		const plan = await core.accountMerge.planMerge(ticket.signedInUserId, ticket.otherUserId);
		res.json({
			// Which side is which, so the screen can say "keep the name you were
			// already signed in as" rather than making the reader work it out.
			provider: ticket.provider,
			signedInUserId: ticket.signedInUserId,
			otherUserId: ticket.otherUserId,
			plan,
		});
	}
	catch (error) {
		BotLogs('SYSTEM', `Merge plan failed: ${error.message}`);
		// A ticket naming an account that has since been merged elsewhere is a
		// stale request, not a server fault — the screen can say so and offer to
		// start again.
		const stale = error.message.startsWith('merge_');
		res.status(stale ? 409 : 500).json({ error: error.message });
	}
});

app.post('/api/account/merge', async (req, res) => {
	const { ticket, reason } = readMergeTicket(req);
	if (!ticket) return res.status(409).json({ error: reason });

	const profileSource = ['google', 'discord', 'manual'].includes(req.body?.profileSource)
		? req.body.profileSource
		: null;

	try {
		const result = await core.accountMerge.mergeAccounts({
			userIdA: ticket.signedInUserId,
			userIdB: ticket.otherUserId,
			profileSource,
			// What proved each side, and nothing that could be replayed: no access
			// token, no refresh token, no authorization code. This row outlives
			// every one of them.
			proof: {
				signedInUserId: ticket.signedInUserId,
				authenticatedProvider: ticket.provider,
				authenticatedProviderUid: ticket.providerUid,
				at: new Date(ticket.createdAt).toISOString(),
			},
		});

		delete req.session.mergeTicket;
		req.session.meguUserId = result.survivorId;
		if (req.session.account) req.session.account.id = result.survivorId;

		await core.users.claimParticipants(result.survivorId).catch(() => undefined);
		const user = await core.users.getUser(result.survivorId);
		if (user && req.session.account) req.session.account.displayName = user.displayName;

		req.session.save(() => res.json({
			ok: true,
			user,
			mergeId: result.mergeId,
			notificationMode: result.notificationMode,
			notified: result.notified,
			duplicateParticipants: result.duplicateParticipants,
		}));
	}
	catch (error) {
		BotLogs('SYSTEM', `Account merge failed: ${error.message}`);
		res.status(409).json({ error: error.message });
	}
});

app.post('/api/account/merge/cancel', (req, res) => {
	if (req.session) delete req.session.mergeTicket;
	res.json({ ok: true });
});

app.post('/api/auth/logout', (req, res) => {
	if (req.session) {
		req.session.destroy(() => {
			res.clearCookie('connect.sid');
			res.json({ success: true });
		});
	}
	else {
		res.json({ success: true });
	}
});

// Mounted on the whole console prefix rather than on the list route alone: the
// cards on that page link straight to /api/guilds/:guildId, and restoring the
// list for the page but not for what the page links to would draw a console
// where every Configure button 401s.
app.use('/api/guilds', async (req, res, next) => {
	recordDashboardTiming(res, 'session_middleware', res.locals.sessionStarted);
	try {
		await ensureDiscordGuilds(req.session);
	}
	catch (error) {
		BotLogs('Web', `Discord guild restore failed: ${error.message}`);
	}
	next();
});

app.get('/api/guilds', async (req, res) => {
	const denial = await discordConsoleDenial(req.session);
	if (denial) return res.status(denial.status).json(denial.body);

	const adminGuildMap = new Map((req.session.adminGuilds || []).map(g => [String(g.id), g]));
	const allUserGuilds = req.session.allGuilds || req.session.adminGuilds || [];
	const guildIds = [...new Set([...allUserGuilds.map(g => g.id), ...(req.session.adminGuilds || []).map(g => g.id)])];

	const presenceStarted = performance.now();
	const ipcRes = await sendIpcRequest({ type: 'check_guilds_presence', guildIds });
	recordDashboardTiming(res, 'bot_presence', presenceStarted);

	// A null response means the bot could not be reached at all — no IPC channel
	// (web.js started standalone instead of forked by index.js), the bot process
	// down, or the request timed out. That is NOT the same as the bot being
	// absent from every server, so it is reported separately rather than
	// collapsed into isBotInGuild: false for all of them.
	const botOnline = ipcRes !== null;
	const presenceMap = (ipcRes && ipcRes.presence) ? ipcRes.presence : {};
	const guildInfoMap = (ipcRes && ipcRes.guildInfo) ? ipcRes.guildInfo : {};

	if (!botOnline) {
		BotLogs('Web', `${COLOR.yellow}Guild presence unavailable — bot process unreachable. Servers will report an unknown state.`);
	}

	const clientId = process.env.DISCORD_CLIENT_ID || config.clientId;
	const seenIds = new Set();
	const enrichedGuilds = [];

	// 1. Process all guilds user is part of
	for (const g of allUserGuilds) {
		const gid = String(g.id);
		if (seenIds.has(gid)) continue;
		seenIds.add(gid);

		const adminGuild = adminGuildMap.get(gid);
		const isAdmin = Boolean(adminGuild);
		const isBotInGuild = botOnline ? !!presenceMap[gid] : null;

		// Non-admin servers: only include if the bot is present in the server
		// (Regular members cannot invite Megu anyway)
		if (!isAdmin && isBotInGuild === false) {
			continue;
		}

		const botInfo = guildInfoMap[gid] || {};
		const inviteUrl = createBotInviteUrl(clientId, gid);

		const isOwner = Boolean((adminGuild && adminGuild.owner) || g.owner);
		let role = 'member';
		if (isOwner) role = 'owner';
		else if (isAdmin) role = 'admin';

		enrichedGuilds.push({
			...g,
			...(adminGuild || {}),
			owner: isOwner,
			isAdmin,
			role,
			banner: (adminGuild && adminGuild.banner) || g.banner || botInfo.banner || null,
			splash: (adminGuild && adminGuild.splash) || g.splash || botInfo.splash || null,
			memberCount: botInfo.memberCount,
			isBotInGuild,
			inviteUrl,
		});
	}

	// 2. Also ensure any adminGuilds not present in allUserGuilds are included
	for (const [gid, ag] of adminGuildMap) {
		if (seenIds.has(gid)) continue;
		seenIds.add(gid);

		const botInfo = guildInfoMap[gid] || {};
		const isBotInGuild = botOnline ? !!presenceMap[gid] : null;
		const inviteUrl = createBotInviteUrl(clientId, gid);

		enrichedGuilds.push({
			...ag,
			isAdmin: true,
			role: ag.owner ? 'owner' : 'admin',
			banner: ag.banner || botInfo.banner || null,
			splash: ag.splash || botInfo.splash || null,
			memberCount: botInfo.memberCount,
			isBotInGuild,
			inviteUrl,
		});
	}

	res.json({ success: true, viewerId: req.session.user?.id, botOnline, guilds: enrichedGuilds });
});

function toBooleanSetting(value, defaultValue = true) {
	if (value === undefined || value === null) return defaultValue;
	if (value === false || value === 'false' || value === 0 || value === '0') return false;
	if (value === true || value === 'true' || value === 1 || value === '1') return true;
	return Boolean(value);
}

/** The guest cookie from /a/<code>, if this browser has one and it is ours. */
function deviceTokenFrom(req) {
	return core.tokens.verifyDeviceToken(req.cookies?.[meguApi.DEVICE_COOKIE]);
}

function safeInternalReturn(value) {
	const path = String(value || '');
	if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\')) return null;
	try {
		const parsed = new URL(path, 'http://megu.local');
		return parsed.origin === 'http://megu.local' ? `${parsed.pathname}${parsed.search}${parsed.hash}` : null;
	}
	catch { return null; }
}

app.get('/api/guilds/:guildId', requireGuildAccess, async (req, res) => {
	const { guildId } = req.params;

	const roleOptions = req.guildAccess.isAdmin && ['role-options', 'role-options-only'].includes(req.query.view);
	const summary = roleOptions || req.query.view === 'summary' || !req.guildAccess.isAdmin;
	const started = performance.now();
	const botDetails = await sendIpcRequest({ type: 'get_guild_details', guildId, summary, roleOptions }, 8000);
	recordDashboardTiming(res, 'bot_details', started);
	const viewerId = req.session.user?.id;
	const sessionGuild = (req.session.adminGuilds || []).find(g => String(g.id) === String(guildId))
		|| (req.session.allGuilds || []).find(g => String(g.id) === String(guildId));
	const guildName = (botDetails && botDetails.name) || (sessionGuild && sessionGuild.name) || 'Discord Server';
	const guildIcon = (botDetails && botDetails.icon) || (sessionGuild && sessionGuild.icon) || null;
	const isBotInGuild = botDetails ? botDetails.exists : false;

	if (!req.guildAccess.isAdmin) {
		const textChannels = (botDetails && botDetails.channels)
			? botDetails.channels.filter(c => c.type === 0 || c.type === 5 || c.type === 'GUILD_TEXT' || c.type === 'GUILD_ANNOUNCEMENT')
			: [];
		return res.json({
			success: true,
			guildId,
			name: guildName,
			icon: guildIcon,
			isBotInGuild,
			isAdmin: false,
			viewerId,
			isOwner: Boolean(req.guildAccess.isOwner),
			isMember: true,
			channels: textChannels,
		});
	}

	if (req.query.view === 'roster' || req.query.view === 'role-options-only') {
		if (!botDetails?.exists) return res.status(503).json({ success: false });
		return res.json({ success: true, members: botDetails.members, roles: botDetails.roles });
	}

	const configStarted = performance.now();
	const vars = await database.getAllGuildVars(guildId);
	recordDashboardTiming(res, 'guild_config', configStarted);

	res.json({
		success: true,
		guildId,
		name: guildName,
		isBotInGuild,
		isAdmin: true,
		viewerId,
		roleCount: botDetails?.roleCount,
		memberCount: botDetails?.memberCount,
		isOwner: Boolean(req.guildAccess.isOwner),
		isMember: true,
		channels: (botDetails && botDetails.channels) || [],
		roles: (botDetails && botDetails.roles) || [],
		members: (botDetails && botDetails.members) || [],
		icon: guildIcon,
		config: {
			welcome_channel_id: vars.welcome_channel_id || null,
			welcome_message_template: vars.welcome_message_template || '',
			welcome_mode: vars.welcome_mode || 'text',
			welcome_embed: typeof vars.welcome_embed === 'string' ? (() => { try { return JSON.parse(vars.welcome_embed); } catch { return null; } })() : (vars.welcome_embed || null),
			leave_channel_id: vars.leave_channel_id || null,
			leave_message_template: vars.leave_message_template || '',
			leave_mode: vars.leave_mode || 'text',
			leave_embed: typeof vars.leave_embed === 'string' ? (() => { try { return JSON.parse(vars.leave_embed); } catch { return null; } })() : (vars.leave_embed || null),
			autorole_id: vars.autorole_id || null,
			autorole_ids: Array.isArray(vars.autorole_ids) ? vars.autorole_ids : (vars.autorole_id ? [vars.autorole_id] : []),
			bot_autorole_ids: Array.isArray(vars.bot_autorole_ids) ? vars.bot_autorole_ids : [],
			tts_channel_id: vars.tts_channel_id || null,
			tts_vc_batch_window_ms: resolveBatchWindow(vars.tts_vc_batch_window_ms),
			tts_waiting_room_channel_id: vars.tts_waiting_room_channel_id || null,
			tts_waiting_room_template: vars.tts_waiting_room_template ?? null,
			tts_channel_template: vars.tts_channel_template ?? null,
			tts_engine: vars.tts_engine || 'EDGE_TTS',
			tts_lang: vars.tts_lang || 'th',
			tts_voice: vars.tts_voice || 'th-TH-NiwatNeural',
			tts_ignore_prefix: vars.tts_ignore_prefix !== false,
			tts_max_length: vars.tts_max_length ? parseInt(vars.tts_max_length, 10) : 200,
			tts_antispam_enabled: vars.tts_antispam_enabled !== false,
			tts_antispam_max_messages: vars.tts_antispam_max_messages ? parseInt(vars.tts_antispam_max_messages, 10) : 3,
			tts_antispam_cooldown_seconds: vars.tts_antispam_cooldown_seconds ? parseInt(vars.tts_antispam_cooldown_seconds, 10) : 30,
			tts_afk_bringback_enabled: vars.tts_afk_bringback_enabled !== false,
			tts_join_greeting_enabled: toBooleanSetting(vars.tts_join_greeting_enabled, false),
			tts_join_greeting_text: vars.tts_join_greeting_text || 'สวัสดีชาวโลก',
			tts_vc_welcome_enabled: vars.tts_vc_welcome_enabled !== false,
			tts_vc_welcome_template: vars.tts_vc_welcome_template !== undefined ? vars.tts_vc_welcome_template : '{username} เข้าดิสมา',
			tts_vc_leave_enabled: vars.tts_vc_leave_enabled !== false,
			tts_vc_leave_template: vars.tts_vc_leave_template !== undefined ? vars.tts_vc_leave_template : '{username} ออกจากดิสแล้ว',
			honeypot_channel_id: vars.honeypot_channel_id || null,
			// Empty means "follow the server's Discord language", which is
			// megu_lang_auto below, so the dashboard can say what that is.
			megu_lang: storedServerLang(vars.megu_lang) || '',
			megu_lang_auto: serverLang({ preferredLocale: botDetails?.preferredLocale || null }),
			reaction_roles: parseReactionRolesMap(vars.reaction_roles),
			automod: parseAutomodConfig(vars.automod),
		},
	});
});

function parseReminderTimeInput(timeStr) {
	if (!timeStr || typeof timeStr !== 'string') return null;
	timeStr = timeStr.trim().toLowerCase();

	const relativeRegex = /^(\d+)([smhd])$/;
	const relativeMatch = timeStr.match(relativeRegex);
	if (relativeMatch) {
		const value = parseInt(relativeMatch[1], 10);
		const unit = relativeMatch[2];
		let ms = 0;
		switch (unit) {
		case 's': ms = value * 1000; break;
		case 'm': ms = value * 60000; break;
		case 'h': ms = value * 3600000; break;
		case 'd': ms = value * 86400000; break;
		}
		return {
			targetTime: Date.now() + ms,
			recurring: false,
		};
	}

	const dailyRegex = /^(\d{1,2})[:.](\d{2})(?:\s*everyday)?$/;
	const dailyMatch = timeStr.match(dailyRegex);
	if (dailyMatch) {
		const hours = parseInt(dailyMatch[1], 10);
		const minutes = parseInt(dailyMatch[2], 10);

		if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
			return null;
		}

		const nowUTC = Date.now();
		const offsetMs = 7 * 60 * 60 * 1000;
		const nowICT = new Date(nowUTC + offsetMs);

		const targetICT = new Date(nowUTC + offsetMs);
		targetICT.setUTCHours(hours, minutes, 0, 0);

		if (targetICT.getTime() <= nowICT.getTime()) {
			targetICT.setUTCDate(targetICT.getUTCDate() + 1);
		}

		return {
			targetTime: targetICT.getTime() - offsetMs,
			recurring: true,
		};
	}

	return null;
}

app.get('/api/guilds/:guildId/my-settings', requireGuildAccess, async (req, res) => {
	const { guildId } = req.params;
	const userId = req.session.user.id;

	try {
		const [nick, announceOptOut, allReminders, botDetails] = await Promise.all([
			database.getUserNick(guildId, userId),
			database.getAnnounceOptOut(guildId, userId),
			database.getActiveReminders(),
			sendIpcRequest({ type: 'get_guild_details', guildId }, 5000),
		]);

		const userReminders = (Array.isArray(allReminders) ? allReminders : [])
			.filter(r => String(r.user_id) === String(userId) && String(r.guild_id) === String(guildId))
			.map(r => ({
				id: r.id,
				channelId: r.channel_id,
				reminderTime: Number(r.reminder_time),
				message: r.message,
				recurring: Boolean(r.recurring),
			}));

		const textChannels = (botDetails && botDetails.channels)
			? botDetails.channels.filter(c => c.type === 0 || c.type === 5 || c.type === 'GUILD_TEXT' || c.type === 'GUILD_ANNOUNCEMENT')
			: [];

		res.json({
			success: true,
			guildId,
			userId,
			nickname: (nick && nick !== 'ใครไม่รู้') ? nick : null,
			announceOptOut: Boolean(announceOptOut),
			reminders: userReminders,
			channels: textChannels,
		});
	}
	catch (error) {
		BotLogs('Web', `Error fetching my-settings for guild ${guildId}: ${error.message}`);
		res.status(500).json({ error: 'Failed to load personal settings.' });
	}
});

app.put('/api/guilds/:guildId/my-settings/nickname', requireGuildAccess, async (req, res) => {
	const { guildId } = req.params;
	const userId = req.session.user.id;
	const username = req.session.user.global_name || req.session.user.username || 'User';

	let nickname = (req.body && req.body.nickname);
	if (typeof nickname === 'string') {
		nickname = nickname.trim();
	} else {
		nickname = '';
	}

	if (nickname.length > 100) {
		return res.status(400).json({ error: 'Nickname must be 100 characters or less.' });
	}

	try {
		const sessionGuild = (req.session.allGuilds || []).find(g => String(g.id) === String(guildId))
			|| (req.session.adminGuilds || []).find(g => String(g.id) === String(guildId));
		const gName = sessionGuild ? sessionGuild.name : 'Discord Server';

		if (nickname) {
			await database.setUserNick(guildId, userId, nickname);
			await database.logAuditEvent(
				guildId,
				'NICKNAME_SELF_UPDATE',
				userId,
				username,
				`Updated their own TTS nickname to "${nickname}"`,
				gName,
			).catch(() => undefined);
		} else {
			await database.deleteUserNick(guildId, userId);
			await database.logAuditEvent(
				guildId,
				'NICKNAME_SELF_RESET',
				userId,
				username,
				'Reset their own TTS nickname to default',
				gName,
			).catch(() => undefined);
		}

		res.json({ success: true, nickname: nickname || null });
	} catch (err) {
		BotLogs('Web', `Error saving self nickname: ${err.message}`);
		res.status(500).json({ error: 'Failed to update nickname.' });
	}
});

app.put('/api/guilds/:guildId/my-settings/announce', requireGuildAccess, async (req, res) => {
	const { guildId } = req.params;
	const userId = req.session.user.id;
	const optOut = Boolean(req.body && req.body.optOut);

	try {
		await database.setAnnounceOptOut(guildId, userId, optOut);
		res.json({ success: true, announceOptOut: optOut });
	} catch (err) {
		BotLogs('Web', `Error updating voice announcement pref: ${err.message}`);
		res.status(500).json({ error: 'Failed to update announcement preference.' });
	}
});

app.post('/api/guilds/:guildId/my-settings/reminders', requireGuildAccess, async (req, res) => {
	const { guildId } = req.params;
	const userId = req.session.user.id;
	const { time, message, channelId } = req.body || {};

	if (!message || typeof message !== 'string' || !message.trim()) {
		return res.status(400).json({ error: 'Reminder message cannot be empty.' });
	}
	if (message.trim().length > 500) {
		return res.status(400).json({ error: 'Reminder message must be 500 characters or less.' });
	}
	if (!channelId || typeof channelId !== 'string' || !/^\d{17,20}$/.test(channelId)) {
		return res.status(400).json({ error: 'A valid text channel must be selected.' });
	}

	const parsed = parseReminderTimeInput(time);
	if (!parsed) {
		return res.status(400).json({ error: 'Invalid time format. Use 10m, 2h, 1d, or 18:00 everyday.' });
	}

	const { targetTime, recurring } = parsed;

	if (!recurring && (targetTime - Date.now() < 5000)) {
		return res.status(400).json({ error: 'Reminder must be set at least 5 seconds in the future.' });
	}
	if (!recurring && (targetTime - Date.now() > 30 * 24 * 60 * 60 * 1000)) {
		return res.status(400).json({ error: 'Reminder cannot be set for more than 30 days.' });
	}

	try {
		await database.addReminder(
			userId,
			guildId,
			channelId,
			targetTime,
			message.trim(),
			recurring,
		);

		res.json({
			success: true,
			reminder: {
				channelId,
				reminderTime: targetTime,
				message: message.trim(),
				recurring,
			},
		});
	} catch (err) {
		BotLogs('Web', `Error creating reminder: ${err.message}`);
		res.status(500).json({ error: 'Failed to create reminder.' });
	}
});

app.delete('/api/guilds/:guildId/my-settings/reminders/:reminderId', requireGuildAccess, async (req, res) => {
	const { guildId, reminderId } = req.params;
	const userId = req.session.user.id;

	try {
		const activeReminders = await database.getActiveReminders();
		const reminder = activeReminders.find(r => String(r.id) === String(reminderId));

		if (!reminder) {
			return res.status(404).json({ error: 'Reminder not found.' });
		}

		if (String(reminder.user_id) !== String(userId) || String(reminder.guild_id) !== String(guildId)) {
			return res.status(403).json({ error: 'Forbidden. You can only delete your own reminders.' });
		}

		await database.deleteReminder(reminder.id);
		res.json({ success: true, deletedId: reminderId });
	} catch (err) {
		BotLogs('Web', `Error deleting reminder: ${err.message}`);
		res.status(500).json({ error: 'Failed to delete reminder.' });
	}
});

app.post('/api/guilds/:guildId/config', requireAdminGuild, async (req, res) => {
	const { guildId } = req.params;
	const {
		welcome_channel_id,
		welcome_message_template,
		welcome_mode,
		welcome_embed,
		leave_channel_id,
		leave_message_template,
		leave_mode,
		leave_embed,
		autorole_id,
		autorole_ids,
		bot_autorole_ids,
		tts_channel_id,
		tts_engine,
		tts_lang,
		tts_voice,
		tts_ignore_prefix,
		tts_max_length,
		tts_antispam_enabled,
		tts_antispam_max_messages,
		tts_antispam_cooldown_seconds,
		tts_afk_bringback_enabled,
		tts_join_greeting_enabled,
		tts_join_greeting_text,
		tts_vc_welcome_enabled,
		tts_vc_welcome_template,
		tts_vc_leave_enabled,
		tts_vc_leave_template,
		honeypot_channel_id,
	} = req.body || {};

	try {
		const oldVars = await database.getAllGuildVars(guildId);
		// Undefined from an older client leaves the language alone.
		let meguLang;
		if ((req.body || {}).megu_lang !== undefined) {
			try {
				meguLang = normalizeServerLang(req.body.megu_lang);
			}
			catch {
				return res.status(400).json({ error: 'Choose a language Megu speaks.', code: 'megu_lang_invalid' });
			}
		}
		const templates = {};
		for (const [key, kind] of [['tts_waiting_room_template', 'waiting'], ['tts_channel_template', 'text']]) {
			const value = (req.body || {})[key];
			if (value === undefined) continue; // Older clients must not erase templates.
			if (!validVoiceTemplate(value, kind)) return res.status(400).json({ error: 'Use a valid voice template with the required placeholder (maximum 300 characters).', code: `${key}_invalid` });
			templates[key] = value || null;
		}
		const batchWindow = (req.body || {}).tts_vc_batch_window_ms === undefined ? resolveBatchWindow(oldVars.tts_vc_batch_window_ms) : (req.body || {}).tts_vc_batch_window_ms;
		if (!validBatchWindow(batchWindow)) return res.status(400).json({ error: 'Use a batching window from 0.5 to 5 seconds.', code: 'tts_batch_window_invalid' });
		const waitingRoom = (req.body || {}).tts_waiting_room_channel_id === undefined ? (oldVars.tts_waiting_room_channel_id || null) : (req.body || {}).tts_waiting_room_channel_id;
		if (waitingRoom !== null && waitingRoom !== '') {
			if (typeof waitingRoom !== 'string' || !/^\d{17,20}$/.test(waitingRoom)) return res.status(400).json({ error: 'Select an available voice channel in this server.', code: 'tts_waiting_room_invalid' });
			const details = await sendIpcRequest({ type: 'get_guild_details', guildId }, 8000);
			if (!details?.channels?.some(channel => channel.id === waitingRoom && channel.type === 2)) return res.status(400).json({ error: 'Select an available voice channel in this server.', code: 'tts_waiting_room_invalid' });
		}

		const desiredRoles = {
			autorole_id: autorole_id || (Array.isArray(autorole_ids) && autorole_ids[0] ? autorole_ids[0] : null),
			autorole_ids: Array.isArray(autorole_ids) ? autorole_ids : (autorole_id ? [autorole_id] : []),
			bot_autorole_ids: Array.isArray(bot_autorole_ids) ? bot_autorole_ids : [],
		};
		const asIds = value => {
			if (typeof value === 'string' && value.startsWith('[')) value = JSON.parse(value);
			return Array.isArray(value) ? value : (value ? [value] : []);
		};
		const changedRoleIds = new Set();
		let rolesChanged = false;
		for (const [key, desired] of Object.entries(desiredRoles)) {
			const before = asIds(oldVars[key]), after = asIds(desired);
			if (JSON.stringify([...before].sort()) !== JSON.stringify([...after].sort())) {
				rolesChanged = true;
				for (const id of after.filter(id => !before.includes(id))) changedRoleIds.add(id);
			}
		}
		// The bot uses the legacy ID whenever the human list is empty. Clearing
		// that list can activate a grant without adding any stored role ID.
		const effectiveHumans = vars => {
			return Array.isArray(vars.autorole_ids) && vars.autorole_ids.length
				? vars.autorole_ids : (vars.autorole_id ? [vars.autorole_id] : []);
		};
		const beforeEffective = effectiveHumans(oldVars);
		const afterEffective = effectiveHumans(desiredRoles);
		if (JSON.stringify([...beforeEffective].sort()) !== JSON.stringify([...afterEffective].sort())) rolesChanged = true;
		for (const id of afterEffective) {
			if (!beforeEffective.includes(id)) changedRoleIds.add(id);
		}
		if (rolesChanged && !await verifyConsoleRoles(req, res, [...changedRoleIds])) return;
		if (!await database.compareAndSetGuildRoleVars(guildId, oldVars, desiredRoles)) {
			return res.status(409).json({ error: 'Automatic role settings changed. Reload and try again.' });
		}

		const roomGreetingEnabled = toBooleanSetting(tts_join_greeting_enabled, false);
		const roomGreetingText = String(tts_join_greeting_text || 'สวัสดีชาวโลก').slice(0, 300);

		await database.setGuildVar(guildId, 'welcome_channel_id', welcome_channel_id || null);
		await database.setGuildVar(guildId, 'welcome_message_template', welcome_message_template || '');
		await database.setGuildVar(guildId, 'welcome_mode', welcome_mode || 'text');
		await database.setGuildVar(guildId, 'welcome_embed', typeof welcome_embed === 'object' && welcome_embed !== null ? JSON.stringify(welcome_embed) : (welcome_embed || ''));
		await database.setGuildVar(guildId, 'leave_channel_id', leave_channel_id || null);
		await database.setGuildVar(guildId, 'leave_message_template', leave_message_template || '');
		await database.setGuildVar(guildId, 'leave_mode', leave_mode || 'text');
		await database.setGuildVar(guildId, 'leave_embed', typeof leave_embed === 'object' && leave_embed !== null ? JSON.stringify(leave_embed) : (leave_embed || ''));
		await database.setGuildVar(guildId, 'tts_vc_batch_window_ms', batchWindow);
		await database.setGuildVar(guildId, 'tts_waiting_room_channel_id', waitingRoom || null);
		await database.setGuildVar(guildId, 'tts_channel_id', tts_channel_id || null);
		await database.setGuildVar(guildId, 'tts_engine', tts_engine || 'EDGE_TTS');
		await database.setGuildVar(guildId, 'tts_lang', tts_lang || 'th');
		await database.setGuildVar(guildId, 'tts_voice', tts_voice || 'th-TH-NiwatNeural');
		await database.setGuildVar(guildId, 'tts_ignore_prefix', tts_ignore_prefix !== false);
		await database.setGuildVar(guildId, 'tts_max_length', tts_max_length ? parseInt(tts_max_length, 10) : 200);
		await database.setGuildVar(guildId, 'tts_antispam_enabled', tts_antispam_enabled !== false);
		await database.setGuildVar(guildId, 'tts_antispam_max_messages', tts_antispam_max_messages ? parseInt(tts_antispam_max_messages, 10) : 3);
		await database.setGuildVar(guildId, 'tts_antispam_cooldown_seconds', tts_antispam_cooldown_seconds ? parseInt(tts_antispam_cooldown_seconds, 10) : 30);
		await database.setGuildVar(guildId, 'tts_afk_bringback_enabled', tts_afk_bringback_enabled !== false);
		await database.setGuildVar(guildId, 'tts_join_greeting_enabled', roomGreetingEnabled);
		await database.setGuildVar(guildId, 'tts_join_greeting_text', roomGreetingText);
		for (const [key, value] of Object.entries(templates)) await database.setGuildVar(guildId, key, value);
		await database.setGuildVar(guildId, 'tts_vc_welcome_enabled', tts_vc_welcome_enabled !== false);
		await database.setGuildVar(guildId, 'tts_vc_welcome_template', tts_vc_welcome_template !== undefined ? tts_vc_welcome_template : '{username} เข้าดิสมา');
		await database.setGuildVar(guildId, 'tts_vc_leave_enabled', tts_vc_leave_enabled !== false);
		await database.setGuildVar(guildId, 'tts_vc_leave_template', tts_vc_leave_template !== undefined ? tts_vc_leave_template : '{username} ออกจากดิสแล้ว');
		await database.setGuildVar(guildId, 'honeypot_channel_id', honeypot_channel_id || null);
		if (meguLang) await database.setGuildVar(guildId, SERVER_LANG_KEY, meguLang);
		else if (meguLang === null) await database.deleteGuildVar(guildId, SERVER_LANG_KEY);

		const savedVars = await database.getAllGuildVars(guildId);
		const greetingWasStored = Object.prototype.hasOwnProperty.call(savedVars, 'tts_join_greeting_enabled')
			&& toBooleanSetting(savedVars.tts_join_greeting_enabled, false) === roomGreetingEnabled
			&& savedVars.tts_join_greeting_text === roomGreetingText;
		if (savedVars.tts_vc_batch_window_ms !== batchWindow || (savedVars.tts_waiting_room_channel_id || null) !== (waitingRoom || null)) throw new Error('Voice settings were not confirmed by the database.');
		if (!greetingWasStored) {
			throw new Error('The room greeting setting was not confirmed by the database.');
		}

		if (process.send) {
			process.send({ target: 'bot', type: 'reload_guild_cache', guildId });
		}

		const sessionGuild = (req.session.adminGuilds || []).find(g => String(g.id) === String(guildId));
		const gName = sessionGuild ? sessionGuild.name : 'Discord Server';
		const uId = req.session.user.id;
		const uName = req.session.user.username;

		// 1. Welcome & Leave Diff
		const welcomeChanged = (welcome_channel_id || null) !== (oldVars.welcome_channel_id || null) || (welcome_message_template || '') !== (oldVars.welcome_message_template || '');
		const leaveChanged = (leave_channel_id || null) !== (oldVars.leave_channel_id || null) || (leave_message_template || '') !== (oldVars.leave_message_template || '');

		if (welcomeChanged || leaveChanged) {
			const wlDetails = [];
			if (welcomeChanged) wlDetails.push(`Welcome: ${welcome_channel_id ? `<#${welcome_channel_id}>` : 'Disabled'} ("${(welcome_message_template || '').substring(0, 30)}")`);
			if (leaveChanged) wlDetails.push(`Leave: ${leave_channel_id ? `<#${leave_channel_id}>` : 'Disabled'} ("${(leave_message_template || '').substring(0, 30)}")`);
			await database.logAuditEvent(guildId, 'WELCOME_LEAVE', uId, uName, wlDetails.join(' | '), gName);
		}

		// 2. AutoRole Diff
		const newHumans = Array.isArray(autorole_ids) ? autorole_ids : (autorole_id ? [autorole_id] : []);
		const oldHumans = Array.isArray(oldVars.autorole_ids) ? oldVars.autorole_ids : (oldVars.autorole_id ? [oldVars.autorole_id] : []);
		const newBots = Array.isArray(bot_autorole_ids) ? bot_autorole_ids : [];
		const oldBots = Array.isArray(oldVars.bot_autorole_ids) ? oldVars.bot_autorole_ids : [];

		if (JSON.stringify(newHumans) !== JSON.stringify(oldHumans) || JSON.stringify(newBots) !== JSON.stringify(oldBots)) {
			const humanRolesStr = newHumans.length > 0 ? newHumans.map(r => `<@&${r}>`).join(', ') : 'None';
			const botRolesStr = newBots.length > 0 ? newBots.map(r => `<@&${r}>`).join(', ') : 'None';
			const arDetails = `Human Roles: [${humanRolesStr}] | Bot Roles: [${botRolesStr}]`;
			await database.logAuditEvent(guildId, 'AUTOROLE', uId, uName, arDetails, gName);
		}

		// 3. Voice TTS Diff
		const ttsChannelChanged = (tts_channel_id || null) !== (oldVars.tts_channel_id || null);
		const ttsEngineChanged = (tts_engine || 'EDGE_TTS') !== (oldVars.tts_engine || 'EDGE_TTS') || (tts_voice || 'th-TH-NiwatNeural') !== (oldVars.tts_voice || 'th-TH-NiwatNeural');
		const ttsSpamChanged = toBooleanSetting(tts_antispam_enabled) !== toBooleanSetting(oldVars.tts_antispam_enabled) || parseInt(tts_antispam_max_messages || 3, 10) !== parseInt(oldVars.tts_antispam_max_messages || 3, 10) || parseInt(tts_antispam_cooldown_seconds || 30, 10) !== parseInt(oldVars.tts_antispam_cooldown_seconds || 30, 10);
		const ttsLengthChanged = parseInt(tts_max_length || 200, 10) !== parseInt(oldVars.tts_max_length || 200, 10);
		const ttsAfkChanged = toBooleanSetting(tts_afk_bringback_enabled) !== toBooleanSetting(oldVars.tts_afk_bringback_enabled);
		const ttsRoomGreetingChanged = roomGreetingEnabled !== toBooleanSetting(oldVars.tts_join_greeting_enabled, false) || roomGreetingText !== (oldVars.tts_join_greeting_text || 'สวัสดีชาวโลก');
		const ttsWelcomeChanged = toBooleanSetting(tts_vc_welcome_enabled) !== toBooleanSetting(oldVars.tts_vc_welcome_enabled) || (tts_vc_welcome_template || '{username} เข้าดิสมา') !== (oldVars.tts_vc_welcome_template || '{username} เข้าดิสมา');
		const ttsLeaveChanged = toBooleanSetting(tts_vc_leave_enabled) !== toBooleanSetting(oldVars.tts_vc_leave_enabled) || (tts_vc_leave_template || '{username} ออกจากดิสแล้ว') !== (oldVars.tts_vc_leave_template || '{username} ออกจากดิสแล้ว');

		const ttsQolChanged = batchWindow !== resolveBatchWindow(oldVars.tts_vc_batch_window_ms) || (waitingRoom || null) !== (oldVars.tts_waiting_room_channel_id || null);
		if (ttsQolChanged || ttsChannelChanged || ttsEngineChanged || ttsSpamChanged || ttsLengthChanged || ttsAfkChanged || ttsRoomGreetingChanged || ttsWelcomeChanged || ttsLeaveChanged) {
			const maxMsgs = tts_antispam_max_messages || 3;
			const cooldown = tts_antispam_cooldown_seconds || 30;
			const maxLen = tts_max_length || 200;
			const ttsDetails = `Channel: ${tts_channel_id ? `<#${tts_channel_id}>` : 'Disabled'} | Engine: ${tts_engine || 'EDGE_TTS'} | Anti-Spam: ${toBooleanSetting(tts_antispam_enabled) ? `ON (${maxMsgs}m/${cooldown}s)` : 'OFF'} | AFK Bringback: ${toBooleanSetting(tts_afk_bringback_enabled) ? 'ON' : 'OFF'} | Room Greeting: ${roomGreetingEnabled ? 'ON' : 'OFF'} | VC Greeting: ${toBooleanSetting(tts_vc_welcome_enabled) ? 'ON' : 'OFF'} | VC Goodbye: ${toBooleanSetting(tts_vc_leave_enabled) ? 'ON' : 'OFF'}`;
			await database.logAuditEvent(guildId, 'VOICE_TTS', uId, uName, ttsDetails, gName);
		}

		// 4. Honeypot Diff
		if ((honeypot_channel_id || null) !== (oldVars.honeypot_channel_id || null)) {
			const hpDetails = `Trap Channel: ${honeypot_channel_id ? `<#${honeypot_channel_id}>` : 'Disabled'}`;
			await database.logAuditEvent(guildId, 'HONEYPOT', uId, uName, hpDetails, gName);
		}

		if (meguLang !== undefined && (meguLang || null) !== storedServerLang(oldVars.megu_lang)) {
			await database.logAuditEvent(guildId, 'MEGU_LANGUAGE', uId, uName, `Bill language: ${meguLang || 'follow Discord'}`, gName);
		}

		res.json({
			success: true,
			message: 'Configuration saved successfully!',
			config: {
				tts_vc_batch_window_ms: batchWindow,
				tts_waiting_room_channel_id: waitingRoom || null,
				tts_waiting_room_template: templates.tts_waiting_room_template !== undefined ? templates.tts_waiting_room_template : (oldVars.tts_waiting_room_template ?? null),
				tts_channel_template: templates.tts_channel_template !== undefined ? templates.tts_channel_template : (oldVars.tts_channel_template ?? null),
				tts_join_greeting_enabled: roomGreetingEnabled,
				tts_join_greeting_text: roomGreetingText,
			},
		});
	}
	catch (error) {
		BotLogs('SYSTEM', `Error updating guild config: ${error.toString()}`);
		res.status(500).json({ error: 'Failed to save configuration.' });
	}
});

app.post('/api/guilds/:guildId/reaction-roles', requireAdminGuild, async (req, res) => {
	const { guildId } = req.params;
	let { action, messageId, messageLink, channelId, emoji, roleId, mode, enabled } = req.body || {};

	try {
		// Parse Discord Message Link if provided (e.g. https://discord.com/channels/123/456/789)
		if (messageLink && typeof messageLink === 'string') {
			const match = messageLink.match(/discord\.com\/channels\/\d+\/(\d+)\/(\d+)/i);
			if (match) {
				channelId = match[1];
				messageId = match[2];
			}
		}

		const rawMap = await database.getGuildVar(guildId, 'reaction_roles');
		let mappings = parseReactionRolesMap(rawMap);
		const entry = mappings[messageId]?.[emoji];
		const existingRoleId = typeof entry === 'string' ? entry : entry?.roleId;
		// Removing/disabling a grant is safe even when its role was deleted or
		// moved above the caller. Enabling it still requires current hierarchy.
		const grantedRoleIds = action === 'toggle'
			? (entry?.enabled === false ? [existingRoleId] : [])
			: (['delete', 'clear_all'].includes(action) || enabled === false ? [] : [roleId]);
		if (!await verifyConsoleRoles(req, res, grantedRoleIds.filter(Boolean))) return;


		const sessionGuild = (req.session.adminGuilds || []).find(g => String(g.id) === String(guildId));
		const gName = sessionGuild ? sessionGuild.name : 'Discord Server';
		const uId = req.session.user.id;
		const uName = req.session.user.username;

		if (action === 'clear_all') {
			await database.setGuildVar(guildId, 'reaction_roles', JSON.stringify({}));
			await database.logAuditEvent(guildId, 'REACTION_ROLE', uId, uName, 'Cleared all reaction role mappings', gName);
			return res.json({ success: true, message: 'All reaction role mappings removed successfully!', reaction_roles: {} });
		}

		if (!messageId || !emoji) {
			return res.status(400).json({ error: 'Missing Message ID/Link or emoji.' });
		}

		if (action === 'delete') {
			if (mappings[messageId] && mappings[messageId][emoji]) {
				delete mappings[messageId][emoji];
				if (Object.keys(mappings[messageId]).length === 0) {
					delete mappings[messageId];
				}
				await database.setGuildVar(guildId, 'reaction_roles', JSON.stringify(mappings));
			}
			await database.logAuditEvent(guildId, 'REACTION_ROLE', uId, uName, `Deleted reaction role mapping ${emoji} on message ${messageId}`, gName);
			return res.json({ success: true, message: 'Reaction role removed successfully!', reaction_roles: mappings });
		}

		if (action === 'toggle') {
			if (mappings[messageId] && mappings[messageId][emoji]) {
				const currentEntry = mappings[messageId][emoji];
				if (typeof currentEntry === 'object' && currentEntry !== null) {
					currentEntry.enabled = currentEntry.enabled === false ? true : false;
				} else {
					mappings[messageId][emoji] = {
						roleId: currentEntry,
						mode: 'toggle',
						enabled: false,
					};
				}
				await database.setGuildVar(guildId, 'reaction_roles', JSON.stringify(mappings));
			}
			await database.logAuditEvent(guildId, 'REACTION_ROLE', uId, uName, `Toggled status for emoji ${emoji} on message ${messageId}`, gName);
			return res.json({ success: true, message: 'Reaction role status toggled!', reaction_roles: mappings });
		}

		if (!roleId) {
			return res.status(400).json({ error: 'Missing roleId.' });
		}

		if (!mappings[messageId]) {
			mappings[messageId] = {};
		}

		mappings[messageId][emoji] = {
			roleId,
			channelId: channelId || null,
			mode: mode || 'toggle',
			enabled: enabled !== false,
		};

		await database.setGuildVar(guildId, 'reaction_roles', JSON.stringify(mappings));

		await database.logAuditEvent(
			guildId,
			'REACTION_ROLE',
			uId,
			uName,
			`Added reaction role mapping ${emoji} -> role <@&${roleId}> on message ${messageId} (Mode: ${mode || 'toggle'})`,
			gName
		);

		// Dispatch IPC to bot to auto-react on Discord message
		if (process.send) {
			process.send({
				target: 'bot',
				type: 'add_reaction_role_react',
				guildId,
				channelId,
				messageId,
				emoji,
			});
		}

		res.json({ success: true, message: 'Reaction role mapping saved & auto-reacted on Discord!', reaction_roles: mappings });
	}
	catch (error) {
		BotLogs('SYSTEM', `Error updating reaction roles via web: ${error.toString()}`);
		res.status(500).json({ error: 'Failed to update reaction role mapping.' });
	}
});

app.post('/api/guilds/:guildId/send-embed', requireAdminGuild, async (req, res) => {
	const { guildId } = req.params;
	const channelId = req.body.channelId;
	const embedData = req.body.embedData || req.body.embed;

	if (!channelId || !embedData) {
		return res.status(400).json({ error: 'Missing channelId or embed data.' });
	}

	const ipcRes = await sendIpcRequest({
		type: 'send_custom_embed',
		guildId,
		channelId,
		embedData,
	}, 5000);

	if (ipcRes && ipcRes.success) {
		const sessionGuild = (req.session.adminGuilds || []).find(g => String(g.id) === String(guildId));
		const gName = sessionGuild ? sessionGuild.name : 'Discord Server';
		const uId = req.session.user.id;
		const uName = req.session.user.username;
		const titleStr = embedData.title ? `"${embedData.title}"` : 'Untitled Embed';
		const descStr = embedData.description ? ` (${embedData.description.substring(0, 40)}...)` : '';

		await database.logAuditEvent(
			guildId,
			'EMBED',
			uId,
			uName,
			`Dispatched custom embed to channel <#${channelId}>: ${titleStr}${descStr}`,
			gName
		).catch(() => undefined);

		res.json({ success: true, message: 'Embed message dispatched successfully to Discord channel!' });
	}
	else {
		res.status(500).json({ error: (ipcRes && ipcRes.error) || 'Failed to dispatch embed via bot process.' });
	}
});

// --- ROLE MANAGEMENT REST ENDPOINTS ---

// Create Role
app.post('/api/guilds/:guildId/roles/create', requireRoleGuild, async (req, res) => {
	const { guildId } = req.params;
	const { name, color, hoist, mentionable } = req.body || {};
	const uId = (req.session && req.session.user && req.session.user.id) || 'Unknown';
	const uName = (req.session && req.session.user && (req.session.user.global_name || req.session.user.username)) || 'Administrator';
	const matchedGuild = (req.session && req.session.adminGuilds && req.session.adminGuilds.find(g => g.id === guildId));
	const gName = matchedGuild ? matchedGuild.name : 'Discord Server';

	const ipcRes = await sendIpcRequest({
		type: 'create_guild_role',
		guildId,
		roleData: { name, color, hoist, mentionable },
		actor: uName,
		actorId: req.actorDiscordId,
	}, 6000);

	if (ipcRes && ipcRes.success) {
		await database.logAuditEvent(
			guildId,
			'ROLE_CREATE',
			uId,
			uName,
			`Created new server role @${ipcRes.role.name} (ID: ${ipcRes.role.id}, Color: ${ipcRes.role.hexColor})`,
			gName
		).catch(() => undefined);

		res.json({ success: true, message: `Role @${ipcRes.role.name} created successfully!`, role: ipcRes.role });
	}
	else {
		res.status(ipcRes?.status || 500).json({ error: (ipcRes && ipcRes.error) || 'Failed to create role on Discord.' });
	}
});

// Update Role
app.post('/api/guilds/:guildId/roles/:roleId/update', requireRoleGuild, async (req, res) => {
	const { guildId, roleId } = req.params;
	const { name, color, hoist, mentionable } = req.body || {};
	const uId = (req.session && req.session.user && req.session.user.id) || 'Unknown';
	const uName = (req.session && req.session.user && (req.session.user.global_name || req.session.user.username)) || 'Administrator';
	const matchedGuild = (req.session && req.session.adminGuilds && req.session.adminGuilds.find(g => g.id === guildId));
	const gName = matchedGuild ? matchedGuild.name : 'Discord Server';

	const ipcRes = await sendIpcRequest({
		type: 'update_guild_role',
		guildId,
		roleId,
		roleData: { name, color, hoist, mentionable },
		actor: uName,
		actorId: req.actorDiscordId,
	}, 6000);

	if (ipcRes && ipcRes.success) {
		await database.logAuditEvent(
			guildId,
			'ROLE_UPDATE',
			uId,
			uName,
			`Updated server role @${ipcRes.role.name} (ID: ${ipcRes.role.id}, Color: ${ipcRes.role.hexColor}, Hoist: ${ipcRes.role.hoist}, Mentionable: ${ipcRes.role.mentionable})`,
			gName
		).catch(() => undefined);

		res.json({ success: true, message: `Role @${ipcRes.role.name} updated successfully!`, role: ipcRes.role });
	}
	else {
		res.status(ipcRes?.status || 500).json({ error: (ipcRes && ipcRes.error) || 'Failed to update role on Discord.' });
	}
});

// Delete Role
app.post('/api/guilds/:guildId/roles/:roleId/delete', requireRoleGuild, async (req, res) => {
	const { guildId, roleId } = req.params;
	const uId = (req.session && req.session.user && req.session.user.id) || 'Unknown';
	const uName = (req.session && req.session.user && (req.session.user.global_name || req.session.user.username)) || 'Administrator';
	const matchedGuild = (req.session && req.session.adminGuilds && req.session.adminGuilds.find(g => g.id === guildId));
	const gName = matchedGuild ? matchedGuild.name : 'Discord Server';

	const ipcRes = await sendIpcRequest({
		type: 'delete_guild_role',
		guildId,
		roleId,
		actor: uName,
		actorId: req.actorDiscordId,
	}, 6000);

	if (ipcRes && ipcRes.success) {
		await database.logAuditEvent(
			guildId,
			'ROLE_DELETE',
			uId,
			uName,
			`Deleted server role @${ipcRes.roleName} (ID: ${roleId})`,
			gName
		).catch(() => undefined);

		res.json({ success: true, message: `Role @${ipcRes.roleName} deleted successfully!` });
	}
	else {
		res.status(ipcRes?.status || 500).json({ error: (ipcRes && ipcRes.error) || 'Failed to delete role on Discord.' });
	}
});

// Get Members for Role Assignment
app.get('/api/guilds/:guildId/members', requireRoleGuild, async (req, res) => {
	const { guildId } = req.params;
	const query = req.query.q || '';

	const ipcRes = await sendIpcRequest({
		type: 'get_guild_members',
		guildId,
		query,
	}, 8000);

	if (ipcRes && ipcRes.success) {
		res.json({ success: true, members: ipcRes.members || [] });
	}
	else {
		res.status(ipcRes?.status || 500).json({ error: (ipcRes && ipcRes.error) || 'Failed to fetch server members.' });
	}
});

// Modify / Batch Set Member Role Assignment
app.post(['/api/guilds/:guildId/members/:memberId/roles', '/api/guilds/:guildId/members/:memberId/set-roles'], requireRoleGuild, async (req, res) => {
	const { guildId, memberId } = req.params;
	const { roleId, action, roleIds } = req.body || {};
	const uId = (req.session && req.session.user && req.session.user.id) || 'Unknown';
	const uName = (req.session && req.session.user && (req.session.user.global_name || req.session.user.username)) || 'Administrator';
	const matchedGuild = (req.session && req.session.adminGuilds && req.session.adminGuilds.find(g => g.id === guildId));
	const gName = matchedGuild ? matchedGuild.name : 'Discord Server';

	// Case 1: Batch Role Update
	if (Array.isArray(roleIds)) {
		const ipcRes = await sendIpcRequest({
			type: 'set_member_roles',
			guildId,
			memberId,
			roleIds,
			actor: uName,
			actorId: req.actorDiscordId,
		}, 8000);

		if (ipcRes && ipcRes.success) {
			await database.logAuditEvent(
				guildId,
				'ROLE_UPDATE',
				uId,
				uName,
				`Updated roles for member <@${memberId}> (${roleIds.length} active roles)`,
				gName
			).catch(() => undefined);

			return res.json({ success: true, message: 'Member roles updated successfully!', roles: ipcRes.roles });
		}
		else {
			return res.status(ipcRes?.status || 500).json({ error: (ipcRes && ipcRes.error) || 'Failed to update member roles.' });
		}
	}

	// Case 2: Single Role Add/Remove
	if (!roleId || !action || !['add', 'remove'].includes(action)) {
		return res.status(400).json({ error: 'Invalid role ID or action.' });
	}

	const ipcRes = await sendIpcRequest({
		type: 'modify_member_role',
		guildId,
		memberId,
		roleId,
		action,
		actor: uName,
		actorId: req.actorDiscordId,
	}, 6000);

	if (ipcRes && ipcRes.success) {
		await database.logAuditEvent(
			guildId,
			action === 'add' ? 'AUTOROLE_ASSIGN' : 'AUTOROLE',
			uId,
			uName,
			`${action === 'add' ? 'Assigned' : 'Removed'} role <@&${roleId}> ${action === 'add' ? 'to' : 'from'} user <@${memberId}>`,
			gName
		).catch(() => undefined);

		res.json({ success: true, message: `Role ${action === 'add' ? 'assigned' : 'removed'} successfully!`, roles: ipcRes.roles });
	}
	else {
		res.status(ipcRes?.status || 500).json({ error: (ipcRes && ipcRes.error) || 'Failed to modify member role.' });
	}
});

// --- Nickname Management Endpoints ---

// Get all custom nicknames for a guild
app.get('/api/guilds/:guildId/nicknames', requireAdminGuild, async (req, res) => {
	const { guildId } = req.params;
	try {
		const nicknames = await database.getAllGuildNicks(guildId);
		res.json({ success: true, nicknames: nicknames || {} });
	} catch (err) {
		res.status(500).json({ error: 'Failed to fetch guild nicknames.' });
	}
});

// Set / update a user's custom nickname
app.post('/api/guilds/:guildId/nicknames/:userId', requireAdminGuild, async (req, res) => {
	const { guildId, userId } = req.params;
	const { nickname } = req.body || {};
	const trimmed = typeof nickname === 'string' ? nickname.trim() : '';

	if (!trimmed) {
		return res.status(400).json({ error: 'Nickname cannot be empty.' });
	}
	if (trimmed.length > 100) {
		return res.status(400).json({ error: 'Nickname must be 100 characters or less.' });
	}

	const uId = (req.session && req.session.user && req.session.user.id) || 'Unknown';
	const uName = (req.session && req.session.user && (req.session.user.global_name || req.session.user.username)) || 'Administrator';
	const matchedGuild = (req.session && req.session.adminGuilds && req.session.adminGuilds.find(g => g.id === guildId));
	const gName = matchedGuild ? matchedGuild.name : 'Discord Server';

	try {
		const previousNick = await database.getUserNick(guildId, userId);
		await database.setUserNick(guildId, userId, trimmed);

		const oldLabel = (previousNick && previousNick !== 'ใครไม่รู้') ? `"${previousNick}"` : 'Default';
		await database.logAuditEvent(
			guildId,
			'NICKNAME_UPDATE',
			uId,
			uName,
			`Updated custom TTS nickname for <@${userId}> from ${oldLabel} to "${trimmed}"`,
			gName,
		).catch(() => undefined);

		res.json({ success: true, userId, nickname: trimmed });
	} catch (err) {
		res.status(500).json({ error: 'Failed to update custom nickname.' });
	}
});

// Delete / reset a user's custom nickname
app.delete('/api/guilds/:guildId/nicknames/:userId', requireAdminGuild, async (req, res) => {
	const { guildId, userId } = req.params;
	const uId = (req.session && req.session.user && req.session.user.id) || 'Unknown';
	const uName = (req.session && req.session.user && (req.session.user.global_name || req.session.user.username)) || 'Administrator';
	const matchedGuild = (req.session && req.session.adminGuilds && req.session.adminGuilds.find(g => g.id === guildId));
	const gName = matchedGuild ? matchedGuild.name : 'Discord Server';

	try {
		const previousNick = await database.getUserNick(guildId, userId);
		await database.deleteUserNick(guildId, userId);

		const oldLabel = (previousNick && previousNick !== 'ใครไม่รู้') ? `"${previousNick}"` : 'None';
		await database.logAuditEvent(
			guildId,
			'NICKNAME_RESET',
			uId,
			uName,
			`Reset custom TTS nickname for <@${userId}> (was ${oldLabel}) back to default`,
			gName,
		).catch(() => undefined);

		res.json({ success: true, userId });
	} catch (err) {
		res.status(500).json({ error: 'Failed to reset custom nickname.' });
	}
});

app.post('/api/guilds/:guildId/automod', requireAdminGuild, async (req, res) => {
	const { guildId } = req.params;
	let automodConfig = req.body || {};
	if (typeof automodConfig === 'string') {
		try { automodConfig = JSON.parse(automodConfig); } catch {}
	}
	if (typeof automodConfig === 'string') {
		try { automodConfig = JSON.parse(automodConfig); } catch {}
	}
	if (typeof automodConfig !== 'object' || automodConfig === null) {
		automodConfig = {};
	}

	try {
		const rawOldAm = await database.getGuildVar(guildId, 'automod');
		let oldAm = {};
		if (typeof rawOldAm === 'string') {
			try { oldAm = JSON.parse(rawOldAm); } catch {}
		}
		else if (typeof rawOldAm === 'object' && rawOldAm !== null) {
			oldAm = rawOldAm;
		}

		await database.setGuildVar(guildId, 'automod', automodConfig);

		if (process.send) {
			process.send({ target: 'bot', type: 'reload_guild_cache', guildId });
		}

		if (JSON.stringify(automodConfig) !== JSON.stringify(oldAm)) {
			const sessionGuild = (req.session.adminGuilds || []).find(g => String(g.id) === String(guildId));
			const gName = sessionGuild ? sessionGuild.name : 'Discord Server';

			const amDetails = `Anti-Spam: ${automodConfig.antispam_enabled !== false ? 'ON' : 'OFF'} | Anti-Invite: ${automodConfig.antiinvite_enabled !== false ? 'ON' : 'OFF'} | Badwords: ${automodConfig.badwords_enabled ? `ON (${(automodConfig.badwords_list || []).length} words)` : 'OFF'} | Action: ${automodConfig.action || 'delete'}`;

			await database.logAuditEvent(
				guildId,
				'AUTOMOD',
				req.session.user.id,
				req.session.user.username,
				amDetails,
				gName
			);
		}

		res.json({ success: true, message: 'Auto-Moderation settings saved successfully!' });
	}
	catch (error) {
		BotLogs('SYSTEM', `Error updating Auto-Mod config: ${error.toString()}`);
		res.status(500).json({ error: 'Failed to save Auto-Moderation configuration.' });
	}
});

app.get('/api/guilds/:guildId/audit-logs', requireAdminGuild, async (req, res) => {
	const { guildId } = req.params;
	const { limit, filter } = req.query;

	try {
		const parsedLimit = Math.min(parseInt(limit || '50', 10), 100);
		const logs = await database.getGuildAuditLogs(guildId, parsedLimit, filter || 'ALL');
		res.json({ success: true, logs: splitInstanceStamp(logs) });
	}
	catch (error) {
		BotLogs('SYSTEM', `Error fetching audit logs for guild ${guildId}: ${error.toString()}`);
		res.status(500).json({ error: 'Failed to fetch audit logs.' });
	}
});

// --- Guild-Specific Audio Queue & Playback Controls ---
app.get('/api/guilds/:guildId/audio-queue', requireAdminGuildPolled, async (req, res) => {
	const { guildId } = req.params;
	try {
		const ipcRes = await sendIpcRequest({ type: 'get_audio_queues' }, 3000);
		const queues = ipcRes?.queues || [];
		const guildQueue = queues.find(q => String(q.guildId) === String(guildId)) || {
			guildId,
			guildName: 'Discord Server',
			playerState: 'idle',
			isBusy: false,
			queueLength: 0,
			currentItem: null,
			items: [],
		};
		res.json({ success: true, queue: guildQueue });
	}
	catch (error) {
		res.status(500).json({ success: false, error: 'Failed to fetch guild audio queue.', queue: null });
	}
});

app.post('/api/guilds/:guildId/audio-queue/skip', requireAdminGuild, async (req, res) => {
	const { guildId } = req.params;
	try {
		const uName = (req.session && req.session.user && (req.session.user.global_name || req.session.user.username)) || 'Administrator';
		const ipcRes = await sendIpcRequest({ type: 'skip_audio_queue', guildId }, 4000);
		BotLogs('TTS', `User ${uName} force skipped audio in server ${guildId}`);
		res.json({ success: !!ipcRes?.success, message: ipcRes?.success ? 'Track skipped successfully!' : 'No track active to skip.' });
	}
	catch (error) {
		res.status(500).json({ success: false, error: 'Failed to skip audio track.' });
	}
});

app.post('/api/guilds/:guildId/audio-queue/remove', requireAdminGuild, async (req, res) => {
	const { guildId } = req.params;
	const { itemId } = req.body || {};
	if (!itemId) return res.status(400).json({ success: false, error: 'Missing itemId parameter.' });
	try {
		const uName = (req.session && req.session.user && (req.session.user.global_name || req.session.user.username)) || 'Administrator';
		const ipcRes = await sendIpcRequest({ type: 'remove_audio_queue_item', guildId, itemId }, 4000);
		BotLogs('TTS', `User ${uName} force removed queue item ${itemId} in server ${guildId}`);
		res.json({ success: !!ipcRes?.success, message: ipcRes?.success ? 'Item removed successfully!' : 'Item not found.' });
	}
	catch (error) {
		res.status(500).json({ success: false, error: 'Failed to remove queue item.' });
	}
});

app.post('/api/guilds/:guildId/audio-queue/clear', requireAdminGuild, async (req, res) => {
	const { guildId } = req.params;
	try {
		const uName = (req.session && req.session.user && (req.session.user.global_name || req.session.user.username)) || 'Administrator';
		const ipcRes = await sendIpcRequest({ type: 'clear_guild_audio_queue', guildId }, 4000);
		BotLogs('TTS', `User ${uName} cleared audio queue for server ${guildId}`);
		res.json({ success: true, message: 'Server audio queue cleared successfully!' });
	}
	catch (error) {
		res.status(500).json({ success: false, error: 'Failed to clear guild audio queue.' });
	}
});

app.post('/api/guilds/:guildId/audio-queue/inject', requireAdminGuild, async (req, res) => {
	const { guildId } = req.params;
	const { text, sound, userName, engine, voice, lang, volume } = req.body || {};
	if (!text && !sound) return res.status(400).json({ success: false, error: 'Missing text or sound parameter.' });
	try {
		const uName = userName || (req.session && req.session.user && (req.session.user.global_name || req.session.user.username)) || 'Dashboard Admin';
		const ipcRes = await sendIpcRequest({
			type: 'force_add_audio_queue',
			guildId,
			text: text || sound,
			sound: sound || undefined,
			userName: uName,
			engine: sound ? 'AUDIO_MP3' : (engine || 'EDGE_TTS'),
			voice: voice || 'th-TH-NiwatNeural',
			lang: lang || 'th',
			volume: typeof volume === 'number' ? volume : 0.5,
		}, 5000);

		if (ipcRes && ipcRes.success) {
			BotLogs('TTS', `User ${uName} enqueued audio (${sound || text}) to server ${guildId}`);
			return res.json({ success: true, message: 'Audio clip enqueued successfully!', id: ipcRes.id });
		}
		return res.status(400).json({ success: false, error: ipcRes?.error || 'Failed to enqueue audio.' });
	}
	catch (error) {
		res.status(500).json({ success: false, error: 'Failed to inject audio clip.' });
	}
});

app.get('/api/guilds/:guildId/audio-logs', requireAdminGuildPolled, async (req, res) => {
	const { guildId } = req.params;
	const { limit, status, search } = req.query;
	try {
		const logs = await database.getAudioLogs({ limit, status, search, guildId });
		res.json({ success: true, logs });
	}
	catch (error) {
		res.status(500).json({ success: false, error: 'Failed to fetch guild audio logs.', logs: [] });
	}
});

let dbDevIdsCache = [];
let lastDbDevFetch = 0;

async function isUserDeveloperAsync(userId) {
	if (!userId) return false;
	try {
		if (Date.now() - lastDbDevFetch > 5000 || dbDevIdsCache.length === 0) {
			dbDevIdsCache = await database.getDeveloperUserIds();
			lastDbDevFetch = Date.now();
		}
		const envDevIds = [process.env.DEVELOPER_USER_ID, process.env.OWNER_ID, process.env.BOT_OWNER_ID].filter(Boolean);
		return dbDevIdsCache.includes(String(userId)) || envDevIds.includes(String(userId));
	}
	catch {
		return false;
	}
}

function isUserDeveloper(userId) {
	if (!userId) return false;
	const envDevIds = [process.env.DEVELOPER_USER_ID, process.env.OWNER_ID, process.env.BOT_OWNER_ID].filter(Boolean);
	return dbDevIdsCache.includes(String(userId)) || envDevIds.includes(String(userId));
}

async function checkDeveloperSessionAsync(req) {
	if (!req || !req.session) return false;

	// Check the Discord identity held by the current session first.
	const discordUserId = req.session.user?.id || req.session.discordUser?.id;
	if (discordUserId && await isUserDeveloperAsync(discordUserId)) {
		return true;
	}

	// Fall back to the Discord identity stored on the Megu account. This covers
	// an older session shape without keeping Google as a developer-login path.
	if (req.session.meguUserId) {
		try {
			const identities = await core.users.getIdentities(req.session.meguUserId);
			for (const id of identities) {
				if (id.provider === 'discord' && await isUserDeveloperAsync(id.provider_uid)) {
					return true;
				}
			}
		}
		catch {}
	}

	return false;
}

// Navbar asks on every page. Cache the answer per identity for a minute so a
// page view does not cost the developer-list and identity queries each time.
const NAV_DEVELOPER_TTL_MS = 60_000;
const navDeveloperCache = new Map();

async function navDeveloperHint(req) {
	const sess = req.session;
	const key = `${sess?.user?.id || sess?.discordUser?.id || ''}|${sess?.meguUserId || ''}`;
	if (key === '|') return false;
	const cached = navDeveloperCache.get(key);
	if (cached && cached.expires > Date.now()) return cached.value;
	const value = await checkDeveloperSessionAsync(req).catch(() => false);
	if (navDeveloperCache.size >= 5000) navDeveloperCache.clear();
	navDeveloperCache.set(key, { value, expires: Date.now() + NAV_DEVELOPER_TTL_MS });
	return value;
}

async function requireDeveloper(req, res, next) {
	try {
		const isDev = await checkDeveloperSessionAsync(req);
		if (!isDev) {
			return res.status(403).json({ error: 'Forbidden: Developer access requires an authorized Discord account.' });
		}
		if (!req.session.user) {
			req.session.user = {
				id: req.session.meguUserId || 'discord_developer',
				username: req.session.identity?.displayName || 'Discord Developer',
			};
		}
		next();
	}
	catch (err) {
		res.status(500).json({ error: 'Failed to verify developer status.' });
	}
}

app.get('/api/developer/check', async (req, res) => {
	try {
		const isDev = await checkDeveloperSessionAsync(req);
		res.json({ success: true, isDeveloper: isDev });
	}
	catch {
		res.json({ success: true, isDeveloper: false });
	}
});

app.get('/api/developer/stats', requireDeveloper, async (req, res) => {
	try {
		const memUsage = process.memoryUsage();
		const botStats = (await sendIpcRequest({ type: 'get_bot_stats' }, 3000)) || {};

		res.json({
			success: true,
			system: {
				ramUsedMB: Math.round(memUsage.rss / 1024 / 1024),
				heapUsedMB: Math.round(memUsage.heapUsed / 1024 / 1024),
				heapTotalMB: Math.round(memUsage.heapTotal / 1024 / 1024),
				uptimeSeconds: Math.floor(process.uptime()),
				nodeVersion: process.version,
				platform: process.platform,
			},
			bot: {
				status: botStats.exists ? 'online' : 'offline',
				pingMs: botStats.pingMs || 0,
				guildCount: botStats.guildsCount || 0,
				userCount: botStats.usersCount || 0,
				voiceConnections: botStats.voiceConnectionsCount || 0,
				readyTimestamp: botStats.readyTimestamp || null,
				guilds: botStats.guilds || [],
			},
			discordBlock: {
				isBlocked: discordBlock.blocked(),
				retryAfterSeconds: discordBlock.retryAfterSeconds(),
				blockedUntil: discordBlock.blockedUntil(),
				invalidRequestStopThreshold: INVALID_REQUEST_STOP_THRESHOLD,
			},
			services: {
				botStatus: botStats.exists ? 'online' : 'offline',
				webStatus: 'online',
				dbStatus: database.isPostgres ? 'postgresql' : 'local_json',
			},
		});
	}
	catch (error) {
		res.status(500).json({ error: 'Failed to fetch developer stats.' });
	}
});

app.get('/api/developer/logs', requireDeveloper, (req, res) => {
	try {
		res.json({ success: true, logs: getRecentLogs() || [] });
	}
	catch (err) {
		res.status(500).json({ success: false, logs: [] });
	}
});

// Durable process history: database-only observability. This route never
// probes Discord and is intentionally separate from the frequently refreshed
// in-memory log buffer.
app.get('/api/developer/health-events', requireDeveloper, async (req, res) => {
	try {
		const limit = Math.min(Math.max(parseInt(req.query.limit || '40', 10) || 40, 1), 100);
		res.json({ success: true, events: await healthLog.list({ limit }) });
	}
	catch {
		res.status(500).json({ success: false, events: [], error: 'Failed to fetch process health history.' });
	}
});

app.get('/api/developer/audio-queues', requireDeveloper, async (req, res) => {
	try {
		const ipcRes = await sendIpcRequest({ type: 'get_audio_queues' }, 3000);
		res.json({ success: true, queues: ipcRes?.queues || [] });
	}
	catch (error) {
		res.status(500).json({ success: false, error: 'Failed to fetch active audio queues.', queues: [] });
	}
});

app.post('/api/developer/audio-queues/skip', requireDeveloper, async (req, res) => {
	const { guildId } = req.body || {};
	if (!guildId) return res.status(400).json({ success: false, error: 'Missing guildId parameter.' });
	try {
		const ipcRes = await sendIpcRequest({ type: 'skip_audio_queue', guildId }, 4000);
		BotLogs('TTS', `Developer ${req.session.user.username} force skipped audio in server ${guildId}`);
		res.json({ success: !!ipcRes?.success, message: ipcRes?.success ? 'Track skipped successfully!' : 'No track active to skip.' });
	}
	catch (error) {
		res.status(500).json({ success: false, error: 'Failed to skip audio queue item.' });
	}
});

app.post('/api/developer/audio-queues/remove', requireDeveloper, async (req, res) => {
	const { guildId, itemId } = req.body || {};
	if (!guildId || !itemId) return res.status(400).json({ success: false, error: 'Missing guildId or itemId parameter.' });
	try {
		const ipcRes = await sendIpcRequest({ type: 'remove_audio_queue_item', guildId, itemId }, 4000);
		BotLogs('TTS', `Developer ${req.session.user.username} force removed queue item ${itemId} in server ${guildId}`);
		res.json({ success: !!ipcRes?.success, message: ipcRes?.success ? 'Queue item removed successfully!' : 'Item not found.' });
	}
	catch (error) {
		res.status(500).json({ success: false, error: 'Failed to remove audio queue item.' });
	}
});

app.post('/api/developer/audio-queues/clear', requireDeveloper, async (req, res) => {
	const { guildId } = req.body || {};
	if (!guildId) return res.status(400).json({ success: false, error: 'Missing guildId parameter.' });
	try {
		const ipcRes = await sendIpcRequest({ type: 'clear_guild_audio_queue', guildId }, 4000);
		BotLogs('TTS', `Developer ${req.session.user.username} cleared audio queue for server ${guildId}`);
		res.json({ success: true, message: 'Server audio queue cleared successfully!' });
	}
	catch (error) {
		res.status(500).json({ success: false, error: 'Failed to clear guild audio queue.' });
	}
});

app.post('/api/developer/audio-queues/add', requireDeveloper, async (req, res) => {
	const { guildId, text, userName, engine, voice, lang } = req.body || {};
	if (!guildId || !text) return res.status(400).json({ success: false, error: 'Missing guildId or text parameter.' });
	try {
		const ipcRes = await sendIpcRequest({
			type: 'force_add_audio_queue',
			guildId,
			text,
			userName: userName || req.session.user.username,
			engine: engine || 'EDGE_TTS',
			voice: voice || 'th-TH-NiwatNeural',
			lang: lang || 'th',
		}, 5000);
		if (ipcRes && ipcRes.success) {
			BotLogs('TTS', `Developer ${req.session.user.username} force enqueued TTS to server ${guildId}: "${text}"`);
			return res.json({ success: true, message: 'TTS enqueued successfully!', id: ipcRes.id });
		}
		return res.status(400).json({ success: false, error: ipcRes?.error || 'Failed to enqueue TTS.' });
	}
	catch (error) {
		res.status(500).json({ success: false, error: 'Failed to add item to audio queue.' });
	}
});

app.get('/api/developer/audio-logs', requireDeveloper, async (req, res) => {
	const { limit, status, search, guildId } = req.query;
	try {
		const logs = await database.getAudioLogs({ limit, status, search, guildId });
		res.json({ success: true, logs });
	}
	catch (error) {
		res.status(500).json({ success: false, error: 'Failed to fetch audio logs.', logs: [] });
	}
});

app.post('/api/developer/audio-logs/purge', requireDeveloper, async (req, res) => {
	const { days } = req.body || {};
	try {
		const retentionDays = parseInt(days || 7, 10);
		const count = await database.cleanOldAudioLogs(retentionDays);
		BotLogs('Web', `Developer ${req.session.user.username} purged audio logs older than ${retentionDays} days (${count} deleted)`);
		res.json({ success: true, message: `Purged ${count} audio log entries older than ${retentionDays} days!`, count });
	}
	catch (error) {
		res.status(500).json({ success: false, error: 'Failed to purge expired audio logs.' });
	}
});

app.get('/api/developer/audit-logs', requireDeveloper, async (req, res) => {
	const { limit, filter, search } = req.query;
	try {
		const parsedLimit = Math.min(parseInt(limit || '100', 10), 200);
		const logs = await database.getGlobalAuditLogs(parsedLimit, filter || 'ALL', search || '');
		res.json({ success: true, logs: splitInstanceStamp(logs) });
	}
	catch (error) {
		res.status(500).json({ error: 'Failed to fetch global audit logs.' });
	}
});

app.post('/api/developer/audit-logs/purge', requireDeveloper, async (req, res) => {
	const { days } = req.body || {};
	try {
		const retentionDays = parseInt(days || 7, 10);
		const count = await database.cleanOldAuditLogs(retentionDays);
		BotLogs('Web', `Developer ${req.session.user.username} purged audit logs older than ${retentionDays} days (${count} deleted)`);
		res.json({ success: true, message: `Purged ${count} audit log entries older than ${retentionDays} days!`, count });
	}
	catch (error) {
		res.status(500).json({ error: 'Failed to purge expired audit logs.' });
	}
});

app.post('/api/developer/action', requireDeveloper, async (req, res) => {
	const { action } = req.body || {};
	try {
		if (action === 'reload_cache') {
			if (process.send) {
				process.send({ target: 'bot', type: 'reload_guild_cache', guildId: 'ALL' });
			}
			BotLogs('SYSTEM', `Developer triggered full bot cache reload via Web Console (${req.session.user.username})`);
			return res.json({ success: true, message: 'Bot cache reload triggered successfully!' });
		}
		if (action === 'clear_queues') {
			const ipcRes = await sendIpcRequest({ type: 'clear_all_audio_queues' }, 5000);
			BotLogs('SYSTEM', `Developer cleared all audio queues via Web Console (${req.session.user.username})`);
			return res.json({ success: true, message: 'All audio queues cleared successfully!' });
		}
		if (action === 'restart_bot') {
			// A restart is a fresh gateway IDENTIFY. During a known IP cooldown it
			// can only prolong the incident, so this rule belongs on the server and
			// cannot be bypassed by an old or hand-written console client.
			if (discordBlock.blocked()) {
				return res.status(409).json({
					success: false,
					error: `Bot restart is disabled during the Discord cooldown. Wait ${Math.max(1, Math.ceil(discordBlock.retryAfterSeconds() / 60))} more minute(s).`,
				});
			}
			if (process.send) {
				process.send({ target: 'bot', type: 'restart_bot' });
			}
			BotLogs('SYSTEM', `Developer triggered Bot Process Restart via Web Console (${req.session.user.username})`);
			return res.json({ success: true, message: 'Bot process restart signal dispatched!' });
		}
		if (action === 'clear_discord_block') {
			discordBlock.clear();
			if (process.send) {
				process.send({ type: 'clear_discord_block' });
			}
			BotLogs('SYSTEM', `Developer cleared Discord rate-limit block guard via Web Console (${req.session.user.username})`);
			return res.json({ success: true, message: 'Discord rate-limit block guard reset successfully!' });
		}
		res.status(400).json({ error: 'Unknown developer action.' });
	}
	catch (error) {
		res.status(500).json({ error: 'Failed to execute developer action.' });
	}
});

// Express sits behind Next, so a browser arriving here at all means the public
// port went to the wrong process. Redirecting to FRONTEND_URL is the right
// answer when the two really are different origins, and an infinite loop when
// they are not — which is precisely what happens to someone who sets
// FRONTEND_URL to the public URL in order to stop the redirect to localhost.
// Say what is actually wrong instead of bouncing them forever.
app.get('/', (req, res) => {
	let sameOrigin = false;
	try {
		sameOrigin = new URL(FRONTEND_URL).host === req.headers.host;
	}
	catch {
		// FRONTEND_URL is not a parseable URL. Redirect and let it fail visibly.
	}

	if (sameOrigin) {
		return res.status(500).send(
			'This is Megu\'s API process answering on the public port. Next should have that port — '
			+ 'set NEXT_PORT (or leave PORT to Next) and give Express a fixed EXPRESS_PORT.',
		);
	}

	res.redirect(FRONTEND_URL);
});

BotLogs('Megu', `Core database: ${COLOR.white}${core.db.describe()}`);
core.initCoreSchema()
	.then(async () => {
		const forgotten = await core.activities.forgetOldSlips(7);
		if (forgotten > 0) BotLogs('Megu', `${COLOR.yellow}Expired ${forgotten} temporary raw slip image(s).`);
	})
	.catch((error) => {
		BotLogs('Megu', `${COLOR.red}Core schema init failed: ${error.message}. Activity features will not work.`);
	});

const server = app.listen(PORT, () => {
	BotLogs('SYSTEM', `Express health check & dashboard server running on port ${PORT}`);
});

// Configure Keep-Alive timeouts to prevent ECONNRESET proxy race conditions with Next.js rewrites
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

let webShutdownPromise = null;
function shutdownWeb(reason, exitCode = 0) {
	if (webShutdownPromise) return webShutdownPromise;
	BotLogs('SYSTEM', `${COLOR.yellow}Shutting down Express REST API (${reason})...`);
	clearInterval(notificationTimer);
	if (projectChannelTimer) clearInterval(projectChannelTimer);
	stopPaymentDueSweep?.();
	stopProjectDeadlineSweep?.();

	const forcedExit = setTimeout(() => process.exit(exitCode), 5_000);
	forcedExit.unref?.();
	webShutdownPromise = (async () => {
		await new Promise(resolve => server.close(() => resolve()));
		await Promise.allSettled([
			database.close(),
			core.db.close({ permanent: true }),
			healthLog.close({ permanent: true }),
		]);
		clearTimeout(forcedExit);
		process.exit(exitCode);
	})();
	return webShutdownPromise;
}

process.once('SIGINT', () => void shutdownWeb('SIGINT'));
process.once('SIGTERM', () => void shutdownWeb('SIGTERM'));

