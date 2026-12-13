import {createServer} from 'node:http';
import {Readable} from 'node:stream';
import {handleRequest} from './broker.mjs';

const port = Number(process.env.PORT ?? 8787);
const server = createServer({requestTimeout: 15000}, async (incoming, outgoing) => {
  try {
    const request = new Request(new URL(incoming.url, 'http://127.0.0.1'), {
      method: incoming.method,
      headers: incoming.headers,
      ...(incoming.method !== 'GET' && incoming.method !== 'HEAD'
        ? {body: Readable.toWeb(incoming), duplex: 'half'} : {}),
    });
    const response = await handleRequest(request, process.env);
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    outgoing.end(await response.text());
  } catch {
    outgoing.writeHead(400, {'Cache-Control': 'no-store'});
    outgoing.end();
  }
});

server.listen(port, '127.0.0.1');
