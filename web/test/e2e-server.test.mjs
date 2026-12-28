// The server of the browser tests (web/e2e/serve.py). A page loads over a
// hundred files. Security software that rules on each new connection can hold
// one for seconds on a busy computer, and a connection per file once added up
// to a page that did not open in 30 s.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { Agent, get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const web = fileURLToPath(new URL('..', import.meta.url));

async function serve(t) {
  const dir = await mkdtemp(join(tmpdir(), 'tpw-serve-'));
  const server = spawn('python3', [join(web, 'e2e/serve.py'), '8850-8899', web, join(dir, 'port')], { stdio: 'ignore' });
  t.after(async () => {
    server.kill();
    await rm(dir, { recursive: true });
  });
  for (let i = 0; i < 200; i++) {
    const port = Number(await readFile(join(dir, 'port'), 'utf8').catch(() => ''));
    if (port) return port;
    await new Promise((done) => setTimeout(done, 50));
  }
  throw new Error('the server did not start');
}

const load = (agent, port, path, headers = {}) => new Promise((done, fail) => {
  const req = get({ agent, port, path, headers, host: '127.0.0.1' }, (res) => {
    let size = 0;
    res.on('data', (chunk) => (size += chunk.length));
    res.on('end', () => done({ status: res.statusCode, size, headers: res.headers, reused: req.reusedSocket }));
  });
  req.on('error', fail);
});

test('a page gets all its files over the connection it has', async (t) => {
  const port = await serve(t);
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  const first = await load(agent, port, '/dom.html');
  assert.equal(first.status, 200);
  const again = await load(agent, port, '/dom.html', { 'If-Modified-Since': first.headers['last-modified'] });
  assert.deepEqual([again.status, again.size, again.reused], [304, 0, true]);
  const module = await load(agent, port, '/src/index.js');
  assert.deepEqual([module.status, module.reused], [200, true]);
  assert.equal(module.headers['cache-control'], 'no-cache');
});
