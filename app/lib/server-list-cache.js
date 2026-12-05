// Only reuse discovery data after the detail API confirms the current viewer.
let entry;

export function rememberServerList(data) {
	entry = data?.viewerId && data.botOnline
		? { viewerId: data.viewerId, guilds: data.guilds, expires: Date.now() + 30_000 }
		: null;
}

export function recentServerList(viewerId) {
	if (!entry || entry.viewerId !== viewerId || Date.now() >= entry.expires) return null;
	return entry.guilds;
}
