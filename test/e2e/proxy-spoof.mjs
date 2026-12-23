import net from 'node:net';
import assert from 'node:assert/strict';

const [destination, authority] = process.argv.slice(2);
assert(net.isIPv4(destination) && /^[a-z0-9.-]+$/.test(authority));
const address = Buffer.from([127, 0, 0, 1, ...destination.split('.').map(Number), 0x30, 0x39, 0x1f, 0x90]);
const name = Buffer.from(authority);
const tlv = Buffer.alloc(3);
tlv[0] = 0x02;
tlv.writeUInt16BE(name.length, 1);
const payload = Buffer.concat([address, tlv, name]);
const header = Buffer.from([13, 10, 13, 10, 0, 13, 10, 81, 85, 73, 84, 10, 0x21, 0x11, 0, 0]);
header.writeUInt16BE(payload.length, 14);
const request = Buffer.from(`GET /api/public/status HTTP/1.1\r\nHost: ${authority}\r\nConnection: close\r\n\r\n`);
async function probe(bytes) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(8080, destination);
    let response = '';
    socket.setTimeout(4000, () => socket.destroy(new Error('Probe timed out')));
    socket.on('connect', () => socket.write(bytes));
    socket.on('data', chunk => { response += chunk.toString('utf8'); });
    socket.on('end', () => resolve(response));
    socket.on('error', error => error.code === 'ECONNRESET' ? resolve(response) : reject(error));
  });
}
const spoofed = await probe(Buffer.concat([header, payload, request]));
assert.match(spoofed, /^HTTP\/1\.1 403 /);
console.log('PASS PROXY v2 from unauthorized peer denied with 403');
const plain = await probe(request);
assert(!/^HTTP\/1\.1 2\d\d /.test(plain));
console.log('PASS plain HTTP on PROXY listener denied');
