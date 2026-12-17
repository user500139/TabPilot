import { createServer } from 'node:http';
import { PiService } from '../host/dist/pi-session.js';
import { fixtureRoute } from './pi-provider.mjs';

// Disposable Native Messaging replacement. Only the temporary extension knows
// the random endpoint. The real Pi runtime, JSONL and Chrome adapter stay in use.
export async function piBridge(root, sample) {
  const key = crypto.randomUUID();
  const service = new PiService(root, key, fixtureRoute(sample));
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/' + key) return res.writeHead(404).end();
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { method, params } = JSON.parse(Buffer.concat(chunks).toString());
      const result = await service.request(method, params);
      res.end(JSON.stringify({ result }));
    } catch (error) {
      res.end(JSON.stringify({ error: error.message }));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: 'http://127.0.0.1:' + server.address().port + '/' + key,
    sessionDir: service.history.dir,
    close() {
      service.shutdown();
      server.closeAllConnections();
      server.close();
    },
  };
}
