// node check.mjs register|tools <label> [--fields]
// Talks to the throwaway stack the way an MCP client does: /api/mcp/<key>.
import { readFileSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const base = 'http://localhost:5000';
const [phase, label = '', flag] = process.argv.slice(2);
const stateFile = process.env.STATE_FILE;
const load = () => JSON.parse(readFileSync(stateFile, 'utf8'));

if (phase === 'register') {
  const res = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      provider: 'LOCAL',
      email: 'synthetic@example.com',
      password: 'synthetic-password',
      company: 'Synthetic',
    }),
  });
  const cookie = res.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .find((c) => c.startsWith('auth='));
  const jwt = res.headers.get('auth') || decodeURIComponent((cookie || '').slice(5));
  assert.ok(res.ok && jwt, `register ${res.status} ${await res.text()}`);
  const self = await (
    await fetch(`${base}/api/user/self`, { headers: { auth: jwt, cookie: `auth=${jwt}` } })
  ).json();
  assert.ok(self.publicApi && self.orgId, 'no workspace key');

  const upload = async (name, type) => {
    const form = new FormData();
    form.append('file', new Blob([readFileSync(`${process.env.MEDIA_DIR}/${name}`)], { type }), name);
    const r = await fetch(`${base}/api/public/v1/upload`, {
      method: 'POST',
      headers: { authorization: self.publicApi },
      body: form,
    });
    const body = await r.text();
    assert.ok(r.ok, `upload ${name} ${r.status} ${body}`);
    return JSON.parse(body).path;
  };
  const state = {
    key: self.publicApi,
    org: self.orgId,
    image: await upload('a.png', 'image/png'),
    video: await upload('a.mp4', 'video/mp4'),
    kept: [],
  };
  writeFileSync(stateFile, JSON.stringify(state));
  console.log('registered, uploaded', state.image, state.video);
  process.exit(0);
}

const state = load();
const rpc = async (method, params, key = state.key) => {
  const res = await fetch(`${base}/api/mcp/${key}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const text = await res.text();
  if (!res.ok) return { status: res.status, text };
  const json = text.trimStart().startsWith('{')
    ? text
    : text.split('\n').filter((l) => l.startsWith('data:')).pop().slice(5);
  return JSON.parse(json);
};
const call = async (name, args) => {
  const res = await rpc('tools/call', { name, arguments: args });
  assert.ok(res.result && !res.result.isError, `${name}: ${JSON.stringify(res).slice(0, 800)}`);
  return res.result.structuredContent ?? JSON.parse(res.result.content[0].text);
};

const bad = await rpc('tools/list', {}, 'not-a-key');
assert.equal(bad.status, 400, 'a wrong key must be refused');

const tools = (await rpc('tools/list', {})).result.tools.map((t) => t.name);
console.log(label, 'tools:', tools.length);

const channels = (await call('integrationList', {})).output;
console.log(label, 'channels:', JSON.stringify(channels));
assert.equal(channels.length, 1);
assert.equal(typeof channels[0].reconnectSuggested, 'boolean');

const year = { startDate: '2027-12-01T00:00:00', endDate: '2028-01-31T00:00:00' };
const list = async () => (await call('postsListTool', year)).output.posts;
const before = await list();
for (const id of state.kept) {
  assert.ok(before.some((p) => p.id === id), `draft ${id} from an earlier stage is gone`);
}

const draft = async (kind, path) => {
  const { output } = await call('integrationSchedulePostTool', {
    socialPost: [
      {
        integrationId: channels[0].id,
        isPremium: false,
        date: '2027-12-31T12:00:00',
        shortLink: false,
        type: 'draft',
        postsAndComments: [{ content: `<p>${label} ${kind}</p>`, attachments: [path] }],
        settings: [],
      },
    ],
  });
  assert.ok(Array.isArray(output), `${kind} draft: ${JSON.stringify(output)}`);
  return output[0].postId;
};
const image = await draft('image', state.image);
const video = await draft('video', state.video);

const after = await list();
for (const id of [image, video]) {
  const post = after.find((p) => p.id === id);
  assert.equal(post?.state, 'DRAFT');
  assert.ok('integrationPicture' in post);
  if (flag === '--fields') assert.ok('note' in post, 'postsListTool has no note');
}

const elsewhere = await rpc('tools/call', {
  name: 'integrationSchedulePostTool',
  arguments: {
    socialPost: [
      {
        integrationId: channels[0].id,
        isPremium: false,
        date: '2027-12-31T12:00:00',
        shortLink: false,
        type: 'draft',
        postsAndComments: [{ content: '<p>other host</p>', attachments: ['https://example.com/a.png'] }],
        settings: [],
      },
    ],
  },
});
console.log(label, 'media on another host:', JSON.stringify(elsewhere).slice(0, 400));
assert.match(JSON.stringify(elsewhere), /URL must contain the domain: localhost:5000/);

// keep the image draft for the next stage, delete the video one
await call('deletePostTool', { id: video });
assert.ok(!(await list()).some((p) => p.id === video), 'deleted draft is still listed');
writeFileSync(stateFile, JSON.stringify({ ...state, kept: [...state.kept, image] }));
console.log(label, 'OK: channel list, posts list, image draft, video draft, delete');
