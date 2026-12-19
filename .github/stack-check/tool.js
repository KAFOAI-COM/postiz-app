// docker compose exec -T postiz node - <command> [...] < tool.js
const { PrismaClient } = require('/app/node_modules/@prisma/client'); const { Client, Connection } = require('/app/node_modules/@temporalio/client');
const p = new PrismaClient(); const [cmd, name, ...rest] = process.argv.slice(2); const id = 'missing-post-workflow';
const need = (ok, what) => { if (!ok) { console.log('WRONG', what); process.exit(1); } console.log('ok', what); };
(async () => {
  const t = new Client({ connection: await Connection.connect({ address: 'temporal:7233' }) }).workflow;
  const find = () => p.post.findFirstOrThrow({ where: { content: { contains: name } } });
  const state = async () => { const d = await t.getHandle(id).describe(); const { events } = await t.getHandle(id).fetchHistory(); const n = (k) => events.filter((e) => e[k]).length;
    return { status: d.status.name, attempt: (d.raw.pendingActivities || [])[0]?.attempt || 0, done: n('activityTaskCompletedEventAttributes'), failed: n('activityTaskFailedEventAttributes') + n('activityTaskTimedOutEventAttributes'), timers: n('timerStartedEventAttributes'), markers: n('markerRecordedEventAttributes') }; };
  if (cmd === 'date') { const x = await find(); await p.post.update({ where: { id: x.id }, data: { publishDate: new Date(Date.now() - rest[0] * 3600000) } }); console.log(name, 'is now', rest[0], 'hours late'); }
  if (cmd === 'drop') { await t.getHandle('post_' + (await find()).id).terminate('test'); console.log(name, 'has no run'); }
  if (cmd === 'status') { const x = await find(); const { apiKey } = await p.organization.findFirstOrThrow(); const r = await fetch('http://localhost:5000/api/public/v1/posts/' + x.id + '/status', { method: 'PUT', headers: { authorization: apiKey, 'content-type': 'application/json' }, body: JSON.stringify({ status: rest[0] }) }); console.log(name, rest[0], r.status); need(r.ok, 'the API set its status'); }
  if (cmd === 'search') { // what the backend does when it starts
    await t.getHandle(id).terminate('test').catch(() => undefined);
    await t.start('missingPostWorkflow', { workflowId: id, taskQueue: 'main' });
    for (let i = 0; name === 'wait' && i < 60 && !(await state()).timers; i++) await new Promise((r) => setTimeout(r, 1000));
    console.log('search', JSON.stringify(await state())); }
  if (cmd === 'third') { // returns the moment the third attempt runs (state 2 is started)
    for (let i = 0; ; i++) { const [a] = (await t.getHandle(id).describe()).raw.pendingActivities || []; if (a?.attempt === 3 && a.state === 2) break; if (i > 9000) throw new Error('no third attempt'); await new Promise((r) => setTimeout(r, 200)); }
    console.log('the third attempt runs'); }
  if (cmd === 'hourly') console.log(JSON.stringify(await state()));
  if (cmd === 'post') { const x = await find(); const run = await t.getHandle('post_' + x.id).describe().then((d) => d.status.name, (e) => e.name); console.log(name, x.state, run, x.error || ''); need(x.state === rest[0] && (!rest[1] || rest[1].split(',').includes(run)), `${name} is ${rest.join(' with its run ')}`); if (rest[2]) need((x.error || '').includes(rest[2]), `its error says: ${rest[2]}`); }
  if (cmd === 'notices') { const all = await p.notifications.findMany(); all.forEach((x) => console.log('NOTICE', x.content)); need(all.length === Number(name) && all.every((x) => x.content.includes(rest[0] || '')), `${name} notice(s) ${rest[0] || ''}`); }
  if (cmd === 'filter') { const x = await find(); const set = (publishDate) => p.post.update({ where: { id: x.id, state: 'QUEUE', publishDate }, data: { error: null }, select: { id: true } }).then(() => 'written', (e) => e.code); need((await set(new Date(+x.publishDate + 1))) === 'P2025', 'a post with another date is not written'); need((await set(x.publishDate)) === 'written', 'the same date is written'); }
  process.exit(0);
})().catch((e) => { console.log('FAILED', cmd, e.message); process.exit(1); });
