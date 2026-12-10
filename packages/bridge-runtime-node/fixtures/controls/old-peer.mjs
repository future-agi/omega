import { createServer } from 'node:http';

// Explicitly fake legacy peer: this is a 501 compatibility control, not runtime proof.
export async function oldPeer(t) {
  const server = createServer((request, response) => {
    const authenticated = request.headers.authorization === 'Bearer synthetic-old-peer';
    const control = request.method === 'POST' && request.url.endsWith('/cancel') || request.method === 'DELETE';
    response.writeHead(authenticated ? control ? 501 : 404 : 401, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: authenticated ? control ? 'Unsupported' : 'Not found' : 'Unauthorized' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}
