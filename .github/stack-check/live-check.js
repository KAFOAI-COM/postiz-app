// Runs inside the Postiz machine: node -e <this file>. The workspace key stays in memory.
// Drafts only, dated 2027-12-31, always deleted again by the ids created here.
const { PrismaClient } = require('/app/node_modules/@prisma/client');
const load = require('module').createRequire('/app/package.json');
const { Client } = load('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = load('@modelcontextprotocol/sdk/client/streamableHttp.js');
const p = new PrismaClient();
const host = 'http://localhost:5000';
let key = '';
const say = (...a) => console.log(...a.map((x) => (key ? String(x).split(key).join('[key]') : String(x))));
const type = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);
const shape = (rows) => {
  const s = {};
  rows.forEach((r) => Object.entries(r).forEach(([k, v]) => { s[k] = s[k] || {}; s[k][type(v)] = (s[k][type(v)] || 0) + 1; }));
  return JSON.stringify(s);
};
const health = async (when) => { const r = await fetch(host + '/api/auth/can-register'); say('health', when, r.status, await r.text()); if (!r.ok) throw new Error('unhealthy'); };
const counts = async () => JSON.stringify({ posts: await p.post.count({ where: { deletedAt: null } }), queue: await p.post.count({ where: { deletedAt: null, state: 'QUEUE' } }), channels: await p.integration.count({ where: { deletedAt: null } }) });
(async () => {
  const started = new Date();
  say('start', started.toISOString());
  await health('before');
  const orgs = await p.organization.findMany({ where: { deletedAt: null, apiKey: { not: null } }, select: { id: true, apiKey: true } });
  if (orgs.length !== 1) throw new Error('expected one workspace, found ' + orgs.length);
  key = orgs[0].apiKey;
  const before = await counts();
  say('counts before', before);
  const live = { organizationId: orgs[0].id, deletedAt: null, inBetweenSteps: false };
  const channel = (await p.integration.findFirst({ where: { ...live, providerIdentifier: 'instagram' } })) || (await p.integration.findFirst({ where: live }));
  const media = (await p.media.findMany({ where: { organizationId: orgs[0].id, deletedAt: null }, select: { path: true }, orderBy: { createdAt: 'desc' } })).map((m) => m.path);
  const pick = (ends) => media.find((m) => m.indexOf(process.env.RESTRICT_UPLOAD_DOMAINS) > -1 && ends.some((e) => m.endsWith(e)));
  const files = { image: pick(['.png', '.jpg', '.jpeg']), video: pick(['.mp4']) };
  say('using', channel.providerIdentifier, 'image', !!files.image, 'video', !!files.video);
  const client = new Client({ name: 'kafo-live-check', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(host + '/api/mcp'), { requestInit: { headers: { Authorization: 'Bearer ' + key } } }));
  const call = async (name, args) => {
    const r = await client.callTool({ name, arguments: args });
    if (r.isError) throw new Error(name + ' refused: ' + JSON.stringify(r.content).slice(0, 400));
    return r.structuredContent.output;
  };
  const tools = (await client.listTools()).tools;
  say('tools', tools.length);
  tools.forEach((t) => say('SCHEMA', t.name, JSON.stringify(t.outputSchema || null)));
  const channels = await call('integrationList', {});
  say('PASS integrationList', channels.length, shape(channels));
  const posts = (await call('postsListTool', { startDate: '2026-12-07T00:00:00', endDate: '2026-12-31T00:00:00' })).posts;
  say('PASS postsListTool', posts.length, shape(posts));
  const day = { startDate: '2027-12-31T00:00:00', endDate: '2027-12-31T23:00:00' };
  const ids = [];
  try {
    for (const kind of ['image', 'video']) {
      const out = await call('integrationSchedulePostTool', { socialPost: [{ integrationId: channel.id, isPremium: false, date: '2027-12-31T12:00:00', shortLink: false, type: 'draft', postsAndComments: [{ content: '<p>KAFO test draft, safe to delete</p>', attachments: [files[kind]] }], settings: [] }] });
      if (!Array.isArray(out)) throw new Error(kind + ' draft refused: ' + JSON.stringify(out).slice(0, 400));
      ids.push(out[0].postId);
      const row = await p.post.findUnique({ where: { id: out[0].postId }, select: { state: true, intervalInDays: true, image: true, publishDate: true } });
      if (row.state !== 'DRAFT' || row.intervalInDays) throw new Error('not a plain draft: ' + row.state);
      say('PASS', kind, 'draft', out[0].postId, row.state, row.publishDate.toISOString(), 'media kept', row.image.indexOf(files[kind]) > -1);
    }
    const listed = (await call('postsListTool', day)).posts.filter((x) => ids.includes(x.id));
    say(listed.length === 2 && listed.every((x) => x.state === 'DRAFT') ? 'PASS' : 'FAIL', 'both drafts listed', listed.length);
  } finally {
    for (const id of ids) say('deleted', id, JSON.stringify(await call('deletePostTool', { id }).catch((e) => String(e.message))));
    const rows = await p.post.findMany({ where: { id: { in: ids } }, select: { id: true, deletedAt: true } });
    const left = (await call('postsListTool', day)).posts.filter((x) => ids.includes(x.id)).length;
    say(rows.every((r) => r.deletedAt) && left === 0 ? 'PASS' : 'FAIL', 'drafts gone', rows.length, 'still listed', left);
  }
  const after = await counts();
  say(after === before ? 'PASS' : 'CHECK', 'counts after', after);
  await client.close();
  await health('after');
  say('end', new Date().toISOString());
  process.exit(0);
})().catch(async (e) => { say('ERR', e.name, String(e.message).slice(0, 500)); await health('after').catch(() => {}); process.exit(1); });
