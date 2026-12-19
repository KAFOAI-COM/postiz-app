const { Client, Connection } = require('/app/node_modules/@temporalio/client');
(async () => { const t = new Client({ connection: await Connection.connect({ address: 'temporal:7233' }) });
  const runs = []; for await (const e of t.workflow.list({ query: 'postId=' + String.fromCharCode(34) + process.env.POST + String.fromCharCode(34) })) runs.push(e.status.name);
  if (process.env.SWEEP) await t.workflow.start('missingPostWorkflow', { workflowId: 'sweep-now-' + Date.now(), taskQueue: 'main' });
  process.stdout.write('RUNS' + runs.sort().join(' ') + 'END', () => process.exit(0)); })();
