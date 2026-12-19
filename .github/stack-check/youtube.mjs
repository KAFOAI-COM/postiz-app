// Several YouTube channels against the stand-in Google. Prints one PASS or FAIL line per check.
import { readFileSync } from 'node:fs'; import { execFileSync } from 'node:child_process'; import { createHash } from 'node:crypto';
const { key, image, video } = JSON.parse(readFileSync(process.env.STATE_FILE, 'utf8')); const base = 'http://localhost:5000/api'; const wait = (s) => new Promise((r) => setTimeout(r, s * 1000));
let failed = 0; const ok = (good, what, seen) => { if (!good) failed++; console.log(good ? 'PASS' : 'FAIL', what, seen === undefined ? '' : '| ' + (typeof seen === 'string' ? seen : JSON.stringify(seen))); };
const raw = async (m, u, b, headers = { authorization: key }) => { const r = await fetch(base + u, { method: m, headers: { 'content-type': 'application/json', ...headers }, body: b && JSON.stringify(b) }); const t = await r.text(); let j; try { j = JSON.parse(t); } catch {} return { s: r.status, j, t: t.slice(0, 300), h: r.headers }; };
const google = async (u = '/') => (await fetch('http://localhost:8081' + u)).json();
const rows = (expire) => JSON.parse(execFileSync('docker', ['compose', 'exec', '-T', ...(expire ? ['-e', 'EXPIRE=1'] : []), 'postiz', 'node', '-e', readFileSync('.github/stack-check/rows.js', 'utf8')], { maxBuffer: 1e8 }).toString().split('ROWS')[1]);
const login = await raw('POST', '/auth/login', { provider: 'LOCAL', email: 'synthetic@example.com', password: 'synthetic-password' });
const cookie = login.h.getSetCookie().find((c) => c.startsWith('auth='))?.split(';')[0].slice(5); const jwt = { auth: login.h.get('auth') || decodeURIComponent(cookie || '') }; console.log('dashboard session:', login.s, !!jwt.auth);
const start = async (code, refresh) => { const { j, t } = await raw('GET', '/public/v1/social/youtube' + (refresh ? '?refresh=' + refresh : '')); if (!j?.url) throw new Error('no sign-in link: ' + t); const state = new URL(j.url).searchParams.get('state'); return raw('POST', '/integrations/social-connect/youtube', { state, code, timezone: '0' }, {}); };
const pick = (row, channel) => raw('POST', `/integrations/provider/${row}/connect`, { id: 'UC-' + channel }, jwt);
const connect = async (code) => { const r = await start(code); const channel = code.split('.')[1]; if (r.j?.pages?.length !== 1) throw new Error('connect ' + code + ' ' + r.s + ' ' + r.t); const s = await pick(r.j.id, channel); if (s.s >= 300) throw new Error('pick ' + code + ' ' + s.s + ' ' + s.t); return rows().channels.find((c) => c.internalId === 'UC-' + channel && !c.deletedAt)?.id; };
const table = async () => { const g = await google(); return rows().channels.filter((c) => !c.deletedAt).map((c) => ({ row: c.id.slice(-5), id: c.internalId, name: c.name, tokenOf: g.access[c.token]?.channel, renewOf: g.renew[c.refreshToken]?.channel, ...(c.inBetweenSteps ? { unfinished: true } : {}), ...(c.refreshNeeded ? { refreshNeeded: true } : {}), ...(c.disabled ? { disabled: true } : {}) })); };
const right = (t, want) => t.length === want.length && want.every((c) => t.some((x) => x.id === 'UC-' + c && x.name === 'Channel ' + c && x.tokenOf === c && x.renewOf === c && !x.unfinished && !x.refreshNeeded && !x.disabled));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

console.log('\n== 5. Google sign-in and registration stay closed');
{ const link = await raw('GET', '/auth/oauth/GOOGLE', undefined, {}); console.log('sign-in link uses the YouTube client:', link.t.includes('client_id=fake-client'));
  const noAuth = (r) => !r.h.get('auth') && !r.h.getSetCookie().some((c) => c.startsWith('auth='));
  const ex = await raw('POST', '/auth/oauth/GOOGLE/exists', { code: 'stranger.Z' }, {}); ok(ex.s < 300 && ex.j?.token && noAuth(ex), 'unknown Google user gets no session', ex.s);
  const reg = await raw('POST', '/auth/register', { provider: 'GOOGLE', providerToken: ex.j?.token, email: 'stranger@example.com', password: '', company: 'Stranger' }, {}); ok(reg.s === 400 && noAuth(reg), 'Google registration is refused', reg.s + ' ' + reg.t);
  const lg = await raw('POST', '/auth/login', { provider: 'GOOGLE', providerToken: ex.j?.token, email: 'stranger@example.com', password: '' }, {}); ok(lg.s === 400 && noAuth(lg), 'Google login is refused', lg.s + ' ' + lg.t);
  const loc = await raw('POST', '/auth/register', { provider: 'LOCAL', email: 'second@example.com', password: 'synthetic-password', company: 'Second' }, {}); ok(loc.s === 400 && noAuth(loc), 'password registration is refused', loc.s + ' ' + loc.t);
  const d = rows(); ok(d.users === 1 && d.orgs === 1, 'still one user and one workspace', [d.users, d.orgs]); }

console.log('\n== 6. Google leaves youtubepartner out');
{ const r = await start('one.A.nopartner'); const t = await table(); console.log(r.s >= 400 ? 'SHOWN' : 'NOT SHOWN', 'this image refuses the connection |', r.s, r.t, '| channels saved:', t.length); }

console.log('\n== 1. Three channels side by side');
const A = await connect('one.A'), B = await connect('one.B'), C = await connect('two.C'); const ids = { A, B, C }; let t = await table(); ok(right(t, ['A', 'B', 'C']), 'A and B of one account and C of another', t);
for (const [c, u] of [['A', 'one'], ['B', 'one'], ['C', 'two']]) { const r = await start(`${u}.${c}`, ids[c]); const now = await table(); ok(r.s < 300 && right(now, ['A', 'B', 'C']) && same(now.map((x) => x.row).sort(), t.map((x) => x.row).sort()), 'reconnect ' + c, r.s); }
for (const [c, code] of [['A', 'one.B'], ['B', 'one.A'], ['A', 'two.C'], ['C', 'one.A']]) { const before = rows().channels; const r = await start(code, ids[c]); ok(r.s >= 400 && same(before, rows().channels), `reconnect ${c} signed in as ${code} is refused and changes nothing`, r.s + ' ' + r.t); }
{ await connect('one.A'); const now = await table(); ok(right(now, ['A', 'B', 'C']), 'A again through Add channel keeps A, B and C', now); console.log('A kept its row id:', rows().channels.some((c) => c.id === ids.A && !c.deletedAt && c.internalId === 'UC-A')); ids.A = rows().channels.find((c) => c.internalId === 'UC-A' && !c.deletedAt)?.id; }
{ await start('one.B'); const half = await table(); console.log('an unfinished connect leaves:', JSON.stringify(half.filter((x) => x.unfinished))); ok(right(half.filter((x) => !x.unfinished), ['A', 'B', 'C']), 'an unfinished connect touches no channel'); ids.A = await connect('one.A'); const now = await table(); ok(right(now, ['A', 'B', 'C']), 'connecting A after the unfinished one for B', now); ids.B = rows().channels.find((c) => c.internalId === 'UC-B' && !c.deletedAt)?.id; }

console.log('\n== 2. Token refresh');
const renewAll = async (date) => { await google('/expire'); rows(true); for (const c of 'ABC') { const r = await raw('GET', `/public/v1/analytics/${ids[c]}?date=${date}`); console.log('  analytics', c, r.s, r.t.slice(0, 80)); } };
await renewAll(7); t = await table(); ok(right(t, ['A', 'B', 'C']), 'all three renewed, each with its own id, name and token', t);
{ const g = await google(); const d = rows().channels.filter((c) => !c.deletedAt); ok(d.every((c) => g.access[c.token]?.valid && new Date(c.tokenExpiration) > new Date()), 'the stored tokens are the new valid ones'); }
await google('/revoke?channel=B'); await renewAll(30); t = await table(); ok(t.filter((x) => x.refreshNeeded).map((x) => x.id).join() === 'UC-B' && right(t.filter((x) => x.id !== 'UC-B'), ['A', 'C']), 'B revoked: only B asks for a reconnect', t);

console.log('\n== 3. Uploads through the real workflow');
const file = (n) => readFileSync(`${process.env.MEDIA_DIR}/${n}`); const sha = (b) => createHash('sha256').update(b).digest('hex').slice(0, 16);
const form = new FormData(); form.append('file', new Blob([file('big.mp4')], { type: 'video/mp4' }), 'big.mp4'); const up = await (await fetch(base + '/public/v1/upload', { method: 'POST', headers: { authorization: key }, body: form })).json(); console.log('large file', file('big.mp4').length, 'bytes', up.path ? 'uploaded' : JSON.stringify(up));
const send = async (c, title, { path = video, kids = 'no', thumb = false, type = 'now' } = {}) => { const r = await raw('POST', '/public/v1/posts', { type, date: type === 'now' ? new Date().toISOString() : '2027-12-31T12:00:00.000Z', shortLink: false, tags: [], posts: [{ integration: { id: ids[c] }, value: [{ content: 'About ' + title, image: [{ id: 'm1', path }] }], settings: { __type: 'youtube', title, type: 'private', selfDeclaredMadeForKids: kids, tags: [], ...(thumb ? { thumbnail: { id: 't1', path: image } } : {}) } }] }); if (r.s >= 300) console.log('POST', title, r.s, r.t); return r.j?.[0]?.postId; };
const refused = await send('B', 'while B is revoked'); await wait(25); { const g = await google(); const p = rows().posts.find((x) => x.id === refused); ok(p?.state === 'ERROR' && !g.sessions.length, 'post to the revoked channel fails and uploads nothing', [refused, p?.state, p?.error, g.sessions.length]); }
{ const r = await start('one.B', ids.B); t = await table(); ok(r.s < 300 && right(t, ['A', 'B', 'C']), 'B reconnected after the revoke', t); }
const jobs = [['A', 'plain for A', {}], ['B', 'plain for B, for kids', { kids: 'yes' }], ['C', 'thumbnail for C', { thumb: true }], ['A', 'CUT large', { path: up.path }], ['B', 'LOST answer', { path: up.path, thumb: true }], ['C', 'BUSY server', { path: up.path }], ['A', 'EXPIRE in the middle', { path: up.path }], ['B', 'NOSTART answer', {}]];
const made = []; for (const [c, title, o] of jobs) made.push([c, title, o, await send(c, title, o)]);
let d; for (let i = 0; i < 90; i++) { await wait(10); d = rows(); if (made.every(([, , , id]) => ['PUBLISHED', 'ERROR'].includes(d.posts.find((p) => p.id === id)?.state))) break; }
await wait(45); d = rows(); const g = await google();
for (const [c, title, o, id] of made) { const v = g.videos.filter((x) => x.title === title); const p = d.posts.find((x) => x.id === id); const s = g.sessions.filter((x) => x.title === title); const want = sha(file(o.path ? 'big.mp4' : 'a.mp4'));
  ok(v.length === 1 && v[0].channel === c && v[0].privacy === 'private' && v[0].kids === (o.kids === 'yes') && v[0].sha === want && !!v[0].thumbnail === !!o.thumb && p?.state === 'PUBLISHED' && p.releaseURL.endsWith(v[0].id), `"${title}" on ${c}: one private video, right channel, same file`, { videos: v.length, channel: v[0]?.channel, privacy: v[0]?.privacy, kids: v[0]?.kids, bytes: v[0]?.bytes, sameFile: v[0]?.sha === want, thumbnail: v[0]?.thumbnail, post: p?.state, error: p?.error || undefined, sessions: s.map((x) => x.log.join(', ')) }); }
ok(g.videos.length === jobs.length, 'videos in total', g.videos.length); t = await table(); ok(right(t, ['A', 'B', 'C']), 'channels unchanged by the uploads', t);

console.log('\n== 4. Public API and MCP');
const mcp = async (name, args) => { const r = await fetch(`${base}/mcp/${key}`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) }); const x = await r.text(); const j = JSON.parse(x.trimStart().startsWith('{') ? x : x.split('\n').filter((l) => l.startsWith('data:')).pop().slice(5)); return j.result?.structuredContent ?? j; };
const list = await (await fetch(base + '/public/v1/integrations', { headers: { authorization: key } })).json(); ok(list.length === 3 && [...'ABC'].every((c) => list.some((x) => x.id === ids[c] && x.name === 'Channel ' + c)), 'API lists each with its own id', list.map((x) => [x.id.slice(-5), x.name]));
const tool = (await mcp('integrationList', {})).output; ok(tool?.length === 3 && [...'ABC'].every((c) => tool.some((x) => x.id === ids[c] && x.name === 'Channel ' + c)), 'MCP lists each with its own id', tool?.map((x) => [x.id.slice(-5), x.name]));
for (const c of 'ABC') { const id = await send(c, 'API draft ' + c, { type: 'draft' });
  const m = await mcp('integrationSchedulePostTool', { socialPost: [{ integrationId: ids[c], isPremium: false, date: '2027-12-31T12:00:00', shortLink: false, type: 'draft', postsAndComments: [{ content: `<p>MCP draft ${c}</p>`, attachments: [video] }], settings: [{ key: 'title', value: 'MCP draft ' + c }, { key: 'type', value: 'private' }, { key: 'selfDeclaredMadeForKids', value: 'no' }] }] });
  const mid = m.output?.[0]?.postId; const ps = rows().posts; const x = ps.find((p) => p.id === id), y = ps.find((p) => p.id === mid); ok(x?.state === 'DRAFT' && x.integrationId === ids[c] && y?.state === 'DRAFT' && y.integrationId === ids[c], `draft for ${c} by API and by MCP`, mid ? [x?.state, y?.state] : m); }

console.log('\n== Suspected bug: two unfinished connects of one account');
{ const one = await start('three.D'); const two = await start('three.E'); console.log('both unfinished connects share one row:', one.j?.id === two.j?.id); const s = await pick(one.j.id, 'D'); t = await table(); const bad = t.find((x) => x.id === 'UC-D');
  console.log(bad && bad.tokenOf !== 'D' ? 'BUG SHOWN' : 'NOT SHOWN', 'picked D in the first window, saved as', JSON.stringify(bad), '| answer', s.s, s.t);
  if (bad) { ids.D = rows().channels.find((c) => c.internalId === 'UC-D' && !c.deletedAt).id; await send('D', 'meant for D'); await wait(60); const v = (await google()).videos.filter((x) => x.title === 'meant for D'); console.log('a video posted to "Channel D" arrived on channel', v.map((x) => x.channel).join() || 'none'); }
  ok(right((await table()).filter((x) => /^UC-[ABC]$/.test(x.id)), ['A', 'B', 'C']), 'A, B and C untouched by it'); }
console.log(`\nRESULT ${failed ? failed + ' failed' : 'every check passed'}`); process.exit(failed ? 1 : 0);
