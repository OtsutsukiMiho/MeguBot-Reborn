'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const express = require('express');
const session = require('express-session');

let now = Date.now();
class Clock extends Date { static now() { return now; } }
const rows = new Map();
const queries = [];
const db = { async query(sql, args) {
	queries.push(sql);
	if (sql.startsWith('SELECT data')) return { rows: rows.has(args[0]) ? [{ data: structuredClone(rows.get(args[0])) }] : [] };
	if (sql.includes('INSERT INTO web_sessions')) rows.set(args[0], structuredClone(args[1]));
	if (sql.startsWith('DELETE FROM web_sessions WHERE sid')) rows.delete(args[0]);
	return { rows: [] };
} };
const storeModule = { exports: {} };
vm.runInNewContext(fs.readFileSync(require.resolve('../adapters/http/pg-session-store'), 'utf8'), {
	require: () => ({ db }), module: storeModule, Date: Clock, setInterval: () => ({ unref() {} }),
});
const { createSessionStore, SESSION_ACTIVITY_WRITE_INTERVAL_MS = 60_000 } = storeModule.exports;
const source = fs.readFileSync(require.resolve('../backend/web/web'), 'utf8');
let activity;
vm.runInNewContext(source.slice(source.indexOf('// Session Timeout &'), source.indexOf('const pendingIpcRequests')), {
	Date: Clock, SESSION_ACTIVITY_WRITE_INTERVAL_MS, BotLogs() {}, COLOR: {}, app: { use(handler) { activity = handler; } },
});
const count = prefix => queries.filter(sql => sql.includes(prefix)).length;
const invoke = (store, method, ...args) => new Promise((resolve, reject) => store[method](...args, (err, result) => err ? reject(err) : resolve(result)));

async function main() {
	const app = express();
	let store = createSessionStore(session);
	app.use(session({ store, secret: 'activity-test', resave: false, saveUninitialized: false, cookie: { maxAge: 86400000 } }));
	app.use(activity);
	app.get('/login', (req, res) => {
		req.session.meguUserId = 'user';
		req.session.loginTimestamp = req.session.lastActivity = now;
		res.json({ ok: true });
	});
	app.get('/me', (req, res) => res.json({ user: req.session.meguUserId || null }));
	app.get('/oauth', (req, res) => { req.session.oauth2Request = { state: 'new-state' }; res.json({ ok: true }); });
	app.get('/logout', (req, res) => req.session.destroy(() => res.json({ ok: true })));
	const server = app.listen(0, '127.0.0.1');
	await new Promise(resolve => server.once('listening', resolve));
	let cookie;
	async function request(path) {
		const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers: cookie ? { cookie } : {} });
		cookie ||= res.headers.get('set-cookie')?.split(';')[0];
		return { status: res.status, body: await res.json() };
	}
	try {
		await request('/login');
		const initialWrites = count('INSERT INTO web_sessions');
		for (let i = 0; i < 10; i++) { now += 1000; assert.equal((await request('/me')).body.user, 'user'); }
		assert.equal(count('INSERT INTO web_sessions'), initialWrites, 'Read requests inside the interval must not rewrite session JSON');
		assert.equal(count('UPDATE web_sessions'), 0, 'Read requests must not replace skipped saves with touch SQL');
		now += 50_000;
		await request('/me');
		assert.equal(count('INSERT INTO web_sessions'), initialWrites + 1, 'Activity is saved at the 60-second boundary');
		await request('/oauth');
		assert.equal(count('INSERT INTO web_sessions'), initialWrites + 2, 'OAuth state changes are still saved immediately');
		const [sid] = rows.keys();
		store = createSessionStore(session);
		assert.equal((await invoke(store, 'get', sid)).oauth2Request.state, 'new-state', 'A new store reads persisted OAuth state');
		await request('/logout');
		assert.equal((await request('/me')).body.user, null, 'Logout removes the persisted session');
	} finally { await new Promise(resolve => server.close(resolve)); }

	function guard(extra, elapsed) {
		const start = now;
		const req = { path: '/api/test', headers: {}, session: { meguUserId: 'user', lastActivity: start, loginTimestamp: start, ...extra } };
		let destroyed = false, admitted = false, status;
		req.session.destroy = callback => { destroyed = true; callback(); };
		const res = { clearCookie() {}, status(code) { status = code; return this; }, json() {} };
		now += elapsed;
		activity(req, res, () => { admitted = true; });
		now = start;
		return { destroyed, admitted, status, lastActivity: req.session.lastActivity };
	}
	assert.equal(guard({}, 59_999).lastActivity, now);
	assert.equal(guard({}, 60_000).lastActivity, now + 60_000);
	assert.equal(guard({}, 30 * 60_000).admitted, true);
	assert.equal(guard({}, 30 * 60_000 + 1).status, 401, 'Persisted idle deadline is not extended');
	assert.equal(guard({ loginTimestamp: now - 86400001 }, 0).status, 401, 'Absolute lifetime is unchanged');
	assert.equal(guard({ userAgent: 'different-browser' }, 0).destroyed, true, 'Fingerprint mismatch still destroys the session');
	const touches = count('UPDATE web_sessions');
	await invoke(createSessionStore(session), 'touch', 'anonymous', { cookie: {} });
	assert.equal(count('UPDATE web_sessions'), touches + 1, 'Anonymous sessions keep their existing touch behavior');
	console.log('Session activity passed: bounded writes, no authenticated touch SQL, OAuth persistence, restart reads, logout and timeout boundaries');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
