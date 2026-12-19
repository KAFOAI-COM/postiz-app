// node late.mjs <name...>: connects the stand-in channel and schedules one post per name for next week
import { readFileSync } from 'node:fs'; import assert from 'node:assert/strict';
const { key } = JSON.parse(readFileSync(process.env.STATE_FILE, 'utf8')); const base = 'http://localhost:5000/api';
const go = async (m, u, b) => { const r = await fetch(base + u, { method: m, headers: { authorization: key, 'content-type': 'application/json' }, body: b && JSON.stringify(b) }); const t = await r.text(); assert.ok(r.ok, `${m} ${u} ${r.status} ${t}`); return JSON.parse(t); };
const { url } = await go('GET', '/public/v1/social/mastodon');
await go('POST', '/integrations/social-connect/mastodon', { state: new URL(url).searchParams.get('state'), code: 'synthetic', timezone: '0' });
const channel = (await go('GET', '/public/v1/integrations')).find((c) => c.identifier === 'mastodon');
for (const content of process.argv.slice(2)) console.log(content, JSON.stringify(await go('POST', '/public/v1/posts', { type: 'schedule', date: new Date(Date.now() + 7 * 86400000).toISOString(), shortLink: false, tags: [], posts: [{ integration: { id: channel.id }, value: [{ content, image: [] }], settings: { __type: 'mastodon' } }] })));
