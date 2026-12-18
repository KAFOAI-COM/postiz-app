const { PrismaClient } = require('/app/node_modules/@prisma/client'); const { Client, Connection } = require('/app/node_modules/@temporalio/client'); const p = new PrismaClient();
(async () => { const t = new Client({ connection: await Connection.connect({ address: 'temporal:7233' }) });
  for (const r of await p.post.findMany({ where: { deletedAt: null, state: { not: 'DRAFT' } }, select: { id: true, content: true, state: true }, orderBy: { createdAt: 'asc' } })) { const w = []; for await (const e of t.workflow.list({ query: 'postId=' + String.fromCharCode(34) + r.id + String.fromCharCode(34) })) w.push(e.type.replace('postWorkflow', '') + ':' + e.status.name); console.log('JOB', r.content.replace(/<[^>]+>/g, ''), r.state, w.sort().join(' ')); }
  process.exit(0); })();
