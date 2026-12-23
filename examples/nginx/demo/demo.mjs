import { createServer } from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { WebSocketServer } from 'ws';

const role = process.env.ROLE;
const instance = randomUUID().slice(0, 8);
const token = process.env.DEMO_TOKEN_FILE ? (await readFile(process.env.DEMO_TOKEN_FILE, 'utf8')).trim() : '';
const sockets = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024, perMessageDeflate: false });
let activeHttp = 0;
let activeSse = 0;
const counts = () => ({ http: activeHttp, sse: activeSse, ws: sockets.clients.size });
const css = `:root{color-scheme:dark;font:16px/1.5 system-ui,sans-serif;background:#101820;color:#e8eef3}*{box-sizing:border-box}body{margin:0;padding:24px;min-height:100svh;display:grid;place-items:center}main{width:min(100%,600px);padding:clamp(24px,6vw,42px);border:1px solid #2b3c4d;border-radius:20px;background:#15212c}header{font-weight:600;letter-spacing:.04em;color:#a8bac9;font-size:.85rem}h1{font-size:clamp(1.7rem,6vw,2.4rem);line-height:1.15;letter-spacing:-.03em}p{color:#b4c6d6}section{border-top:1px solid #2b3c4d;padding:16px 0}button,a{font:inherit;font-weight:650;color:#96e7bc}button{background:#96e7bc;color:#142a21;border:0;border-radius:10px;padding:12px 18px;cursor:pointer;width:100%}output{display:block;color:#b1dccc;margin-top:8px;font:13px/1.5 ui-monospace,monospace;overflow-wrap:anywhere}small{color:#a1b1bf}`;
const page = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Tunnel Publish</title><style>${css}</style></head><body><main><header>TUNNEL PUBLISH</header><h1>Локальный проект в интернете</h1><p>Страница доставлена через OpenTunnel и Nginx. API и хранилище работают в отдельных Docker-контейнерах.</p><section><button id="api">Проверить API</button><output id="api-output" aria-live="polite"></output></section><section><button id="ws">Проверить WebSocket</button><output id="ws-output" aria-live="polite"></output></section><section><button id="sse">Проверить SSE</button><output id="sse-output" aria-live="polite"></output></section><p><a href="/admin/">Проверить закрытый маршрут</a> (404)</p><small>Web instance: ${instance}</small></main><script>
const output=(id,value)=>document.getElementById(id+'-output').textContent=value;
async function api(){output('api','Подключение...');try{const [a,b]=await Promise.all([fetch('/api/public/status'),fetch('/api/public/data')]); if(!a.ok||!b.ok)throw Error('HTTP '+a.status+' / '+b.status);const data=await a.json(),vault=await b.json();output('api','API OK · '+data.instance+' · VAULT OK · '+vault.vault.instance)}catch(e){output('api','Ошибка: '+e.message)}}
let activeWs; document.getElementById('ws').onclick=()=>{activeWs?.close();output('ws','Подключение...');const ws=new WebSocket('wss://'+location.host+'/ws');activeWs=ws;ws.onmessage=event=>{const data=JSON.parse(event.data);if(data.type==='hello')ws.send(JSON.stringify({message:'hello'}));else{output('ws','WebSocket OK · '+data.connectionId.slice(0,8));ws.close()}};ws.onerror=()=>output('ws','Ошибка подключения')};
let activeSse; document.getElementById('sse').onclick=()=>{activeSse?.close();output('sse','Подключение...');const source=new EventSource('/events');activeSse=source;source.onmessage=event=>{const data=JSON.parse(event.data);output('sse','SSE OK · событие '+data.index+' / 12');if(data.index===12)source.close()};source.onerror=()=>{output('sse','Ошибка подключения');source.close()}};
document.getElementById('api').onclick=api;api();</script></body></html>`;

function json(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Demo-Service': role });
  response.end(JSON.stringify(value));
}
function authorized(request) {
  if (!token || typeof request.headers.authorization !== 'string') return false;
  const actual = Buffer.from(request.headers.authorization);
  const expected = Buffer.from(`Bearer ${token}`);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url, 'http://localhost');
  const path = url.pathname;
  try {
    if (role === 'web' && request.method === 'GET' && path === '/') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Demo-Service': role });
      return response.end(page);
    }
    if (role === 'vault' && request.method === 'GET' && path === '/ping') {
      return json(response, 200, { service: role, instance, record: 'synthetic-demo' });
    }
    if (role !== 'api') return json(response, 404, { error: 'not found' });
    if (request.method === 'GET' && path === '/api/public/status') {
      return json(response, 200, { service: role, instance, requestId: randomUUID(), active: counts(), forwarding: {
        ip: request.headers['x-real-ip'] ?? null, for: request.headers['x-forwarded-for'] ?? null,
        host: request.headers.host ?? null, proto: request.headers['x-forwarded-proto'] ?? null,
        forwarded: request.headers.forwarded ?? null, authenticatedUser: request.headers['x-authenticated-user'] ?? null,
        cfIp: request.headers['cf-connecting-ip'] ?? null, originalUrl: request.headers['x-original-url'] ?? null,
      }});
    }
    if (request.method === 'GET' && path === '/api/public/data') {
      const upstream = await fetch('http://vault:9090/ping', { signal: AbortSignal.timeout(3000) });
      if (!upstream.ok) throw new Error('vault unavailable');
      return json(response, 200, { service: role, instance, vault: await upstream.json() });
    }
    if (request.method === 'GET' && path === '/api/public/protected') {
      return authorized(request) ? json(response, 200, { service: role, protected: true }) : json(response, 401, { error: 'authentication required' });
    }
    if (request.method === 'GET' && path === '/api/admin') return json(response, 200, { internal: true });
    if (request.method === 'GET' && path === '/api/public/delay') {
      const started = performance.now();
      activeHttp += 1;
      const activeAtStart = counts();
      setTimeout(() => {
        activeHttp -= 1;
        if (!response.destroyed) json(response, 200, { instance, requestId: randomUUID(), started, ended: performance.now(), delayMs: 1200, activeAtStart });
      }, 1200);
      return;
    }
    if (request.method === 'GET' && path === '/events') {
      const streamId = randomUUID();
      activeSse += 1;
      const started = performance.now();
      let index = 0;
      const limit = url.searchParams.get('monitor') === '1' ? 120 : 12;
      response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
      response.flushHeaders();
      function emit() {
        index += 1;
        response.write(`id: ${index}\ndata: ${JSON.stringify({ instance, streamId, index, elapsedMs: performance.now()-started, active: counts() })}\n\n`);
        if (index >= limit) response.end();
      }
      const timer = setInterval(emit, 500);
      response.once('close', () => { clearInterval(timer); activeSse -= 1; });
      emit();
      return;
    }
    if (request.method === 'POST' && path === '/api/public/echo') {
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > 65536) return json(response, 413, { error: 'too large' });
      }
      return json(response, 200, { service: role, bytes: size });
    }
    return json(response, 404, { error: 'not found' });
  } catch { if (!response.headersSent) return json(response, 502, { error: 'upstream unavailable' }); response.destroy(); }
});
server.on('upgrade', (request, socket, head) => {
  if (role !== 'api' || request.url !== '/ws') return socket.destroy();
  sockets.handleUpgrade(request, socket, head, ws => sockets.emit('connection', ws));
});
sockets.on('connection', ws => {
  const connectionId = randomUUID();
  ws.send(JSON.stringify({ type: 'hello', instance, connectionId, active: counts() }));
  ws.on('message', (data, binary) => {
    if (binary) return ws.send(data, { binary: true });
    let value;
    try { value = JSON.parse(data.toString()); } catch { return ws.close(1007, 'invalid JSON'); }
    ws.send(JSON.stringify({ type: 'echo', instance, connectionId, value, active: counts() }));
  });
});
server.listen(Number(process.env.PORT), '0.0.0.0', () => console.log(`${role} ready ${instance}`));
