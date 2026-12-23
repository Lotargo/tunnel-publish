import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';

const instance = randomUUID().slice(0, 8);
const page = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Tunnel Publish</title>
<h1>Tunnel Publish works</h1>
<p>This page is served by a local HTTP application through OpenTunnel.</p>
<p>Instance: ${instance}</p>
<p><a href="/api/status">Check live API</a></p>
</html>`;

createServer((request, response) => {
  if (request.method === 'GET' && request.url === '/') {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return response.end(page);
  }
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.setHeader('Cache-Control', 'no-store');
  if (request.method === 'GET' && request.url === '/api/status') {
    return response.end(JSON.stringify({ ok: true, instance, requestId: randomUUID() }));
  }
  response.writeHead(404);
  response.end(JSON.stringify({ error: 'not found' }));
}).listen(8080, '0.0.0.0');
