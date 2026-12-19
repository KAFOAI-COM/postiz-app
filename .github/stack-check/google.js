// A stand-in Google for the throwaway stack: sign-in, channels, resumable uploads, thumbnails.
// The sign-in code says who signs in and which channel they choose: "<user>.<channel>[.nopartner]".
// Like Google, a token belongs to ONE channel, channels of one account share the user id, and
// channels.list by id answers for any channel. Faults are chosen by a word in the video title.
const https = require('https'); const http = require('http'); const fs = require('fs'); const crypto = require('crypto');
const ALL = ['userinfo.profile', 'userinfo.email', 'youtube', 'youtube.force-ssl', 'youtube.readonly', 'youtube.upload', 'youtubepartner', 'yt-analytics.readonly'].map((x) => 'https://www.googleapis.com/auth/' + x);
const access = {}, renew = {}, sessions = {}, videos = [], calls = []; let n = 0, quota = false;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const issue = (who) => { const t = 'at-' + who.channel + '-' + ++n; access[t] = { ...who, valid: true }; return t; };
const read = (q) => new Promise((ok) => { const b = []; q.on('data', (d) => b.push(d)); q.on('end', () => ok(Buffer.concat(b))); q.on('error', () => ok(Buffer.concat(b))); });
const handler = async (q, s) => {
  const u = new URL(q.url, 'https://google'); const p = u.pathname;
  const json = (c, o, h = {}) => { s.writeHead(c, { 'content-type': 'application/json', ...h }); s.end(JSON.stringify(o)); };
  const me = access[(q.headers.authorization || '').replace(/^Bearer /, '')];
  const denied = () => json(401, { error: { code: 401, status: 'UNAUTHENTICATED', message: 'Invalid Credentials' } });
  if (p.startsWith('/pic')) { s.writeHead(200, { 'content-type': 'image/png' }); return s.end(PNG); }
  if (p === '/token') {
    const f = new URLSearchParams((await read(q)).toString());
    if (f.get('grant_type') === 'refresh_token') {
      const r = renew[f.get('refresh_token')]; calls.push('renew ' + (r ? r.channel + (r.revoked ? ' refused' : '') : 'unknown'));
      if (!r || r.revoked) return json(400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' });
      return json(200, { access_token: issue(r), expires_in: 3599, token_type: 'Bearer', scope: r.scope });
    }
    const [user, channel, flag] = String(f.get('code')).split('.');
    const who = { user, channel, scope: ALL.filter((x) => flag !== 'nopartner' || !x.endsWith('partner')).join(' ') };
    const r = 'rt-' + channel + '-' + ++n; renew[r] = who;
    return json(200, { access_token: issue(who), refresh_token: r, expires_in: 3599, token_type: 'Bearer', scope: who.scope });
  }
  if (p.startsWith('/upload/session/')) {
    const x = sessions[p.split('/').pop()]; const range = q.headers['content-range'] || '';
    if (!x) { await read(q); return json(404, {}); }
    if (!me || !me.valid) { await read(q); x.log.push('401'); return denied(); }
    const ack = () => { s.writeHead(308, x.data.length ? { range: 'bytes=0-' + (x.data.length - 1) } : {}); s.end(); };
    if (range.startsWith('bytes */')) { await read(q); x.log.push('probe ' + x.data.length + (x.id ? ' done' : '')); return x.id ? json(200, { id: x.id }) : ack(); }
    const start = Number(/bytes (\d+)-/.exec(range)[1]); x.chunks++;
    const once = (k) => x.title.includes(k) && !x.hit && (x.hit = true);
    if (x.chunks === 2 && once('CUT')) {
      const got = []; let size = 0;
      q.on('error', () => {});
      q.on('data', (d) => { got.push(d); size += d.length; if (size > 3000000 && !q.destroyed) { x.data = Buffer.concat([x.data, Buffer.concat(got).subarray(0, 2883584)]); x.log.push('cut at ' + x.data.length); q.destroy(); } });
      return;
    }
    const body = await read(q);
    if (once('BUSY')) { x.log.push('503'); return json(503, { error: { code: 503, message: 'Backend Error' } }); }
    if (x.chunks === 2 && once('EXPIRE')) { me.valid = false; x.log.push('token expired, 401'); return denied(); }
    if (start !== x.data.length) { x.log.push('WRONG OFFSET ' + start); return json(400, { error: { message: 'bad offset' } }); }
    x.data = Buffer.concat([x.data, body]); x.log.push('chunk ' + start + '+' + body.length);
    if (x.data.length < x.size) return ack();
    x.id = 'video' + (videos.length + 1);
    videos.push({ id: x.id, channel: x.channel, title: x.title, privacy: x.status.privacyStatus, kids: x.status.selfDeclaredMadeForKids, bytes: x.data.length, sha: crypto.createHash('sha256').update(x.data).digest('hex').slice(0, 16), thumbnail: 0, looks: 0 });
    if (once('LOST')) { x.log.push('answer lost'); return q.socket.destroy(); }
    return json(200, { id: x.id });
  }
  if (!me || !me.valid) { await read(q); return p === '/tokeninfo' ? json(400, { error: 'invalid_token' }) : denied(); }
  if (p === '/tokeninfo') { await read(q); return json(200, { scope: me.scope, expires_in: 3599, aud: 'fake' }); }
  if (p === '/oauth2/v2/userinfo') return json(200, { id: 'google-' + me.user, name: 'Person ' + me.user, email: me.user + '@example.com', picture: 'https://www.googleapis.com/pic/' + me.user + '.png' });
  if (p === '/youtube/v3/channels') {
    if (quota) { calls.push('channels refused, quota'); return json(403, { error: { code: 403, message: 'The request cannot be completed because you have exceeded your quota.', errors: [{ domain: 'youtube.quota', reason: 'quotaExceeded' }] } }); }
    const mine = u.searchParams.get('mine') === 'true'; const ids = mine ? [me.channel] : u.searchParams.getAll('id').map((i) => i.replace('UC-', ''));
    calls.push('channels ' + (mine ? 'mine ' : 'id ') + ids + ' as ' + me.channel);
    return json(200, { items: ids.map((c) => ({ id: 'UC-' + c, snippet: { title: 'Channel ' + c, customUrl: '@channel-' + c.toLowerCase(), thumbnails: { default: { url: 'https://www.googleapis.com/pic/' + c + '.png' } } }, statistics: { subscriberCount: '1' }, contentDetails: {} })) });
  }
  if (p === '/v2/reports') { calls.push('analytics as ' + me.channel); return json(200, { columnHeaders: [{ name: 'day' }, { name: 'views' }], rows: [['2026-12-01', 1]] }); }
  if (p === '/upload/youtube/v3/videos') {
    const b = JSON.parse((await read(q)).toString()); const id = 's' + ++n; const again = Object.values(sessions).some((x) => x.title === b.snippet.title);
    sessions[id] = { channel: me.channel, title: b.snippet.title, status: b.status, size: Number(q.headers['x-upload-content-length']), data: Buffer.alloc(0), chunks: 0, log: [] };
    if (b.snippet.title.includes('NOSTART') && !again) { sessions[id].log.push('start answer lost'); return q.socket.destroy(); }
    return json(200, {}, { location: 'https://www.googleapis.com/upload/session/' + id });
  }
  if (p === '/youtube/v3/videos') { const v = videos.find((x) => x.id === u.searchParams.get('id')); if (v) v.looks++; return json(200, { items: v ? [{ id: v.id, processingDetails: { processingStatus: v.looks > 1 ? 'succeeded' : 'processing' } }] : [] }); }
  if (p === '/upload/youtube/v3/thumbnails/set') { const b = await read(q); const v = videos.find((x) => x.id === u.searchParams.get('videoId')); if (!v || v.channel !== me.channel) return json(403, { error: { message: 'not your video' } }); v.thumbnail = b.length; return json(200, { items: [] }); }
  await read(q); console.log('UNKNOWN', q.method, q.headers.host, q.url); json(404, {});
};
https.createServer({ key: fs.readFileSync('/tls/key.pem'), cert: fs.readFileSync('/tls/cert.pem') }, (q, s) => handler(q, s).catch((e) => { console.log('ERR', q.url, e.stack); s.destroy(); })).listen(443);
// Plain control port for the check: shows everything recorded, expires or revokes tokens.
http.createServer((q, s) => {
  const u = new URL(q.url, 'http://x'); const c = u.searchParams.get('channel');
  if (u.pathname === '/expire') Object.values(access).forEach((a) => { if (!c || a.channel === c) a.valid = false; });
  if (u.pathname === '/quota') quota = u.searchParams.get('on') === '1';
  if (u.pathname === '/revoke') Object.values(renew).forEach((a) => { if (a.channel === c) a.revoked = true; });
  s.end(JSON.stringify({ access, renew, videos, calls, sessions: Object.entries(sessions).map(([id, x]) => ({ id, channel: x.channel, title: x.title, video: x.id, log: x.log })) }));
}).listen(8080);
