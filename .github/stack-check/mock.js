// A stand-in Mastodon: says yes to everything and logs each post it receives.
let n = 0;
require('http').createServer((q, s) => {
  let b = ''; q.on('data', (d) => (b += d)); q.on('end', () => {
    s.setHeader('content-type', 'application/json');
    if (q.url.startsWith('/api/v1/statuses')) {
      const text = (/(REPEAT|SINGLE|CONTROL)/.exec(b) || [])[1] || 'other';
      if (q.method === 'POST') console.log('SENT', new Date().toISOString(), text);
      return s.end(JSON.stringify({ id: 's' + ++n, url: 'http://mock:8080/s' + n }));
    }
    if (q.url.startsWith('/oauth/token')) return s.end(JSON.stringify({ access_token: 'synthetic' }));
    s.end(JSON.stringify({ id: 'synthetic', username: 'demo', display_name: 'Demo', acct: 'demo', avatar: '' }));
  });
}).listen(8080);
