// Carries WebDriver BiDi between Firefox and a Python test, because Node has
// a WebSocket built in and Python does not.
//
// Starts Firefox headless on a profile of its own (argv: binary, profile),
// then passes BiDi through: one JSON command per line on stdin, one JSON
// reply or event per line on stdout. Closing stdin ends Firefox.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const [binary, profile] = process.argv.slice(2);

// Port 0 lets Firefox pick, so runs side by side never meet. System access
// is what lets the harness set the print medium, which BiDi has no command for.
const firefox = spawn(binary, [
  '-profile', profile, '-no-remote', '-headless',
  '--remote-debugging-port=0', 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, MOZ_CRASHREPORTER_DISABLE: '1', MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' } });

const stop = (code) => {
  firefox.kill();
  process.exitCode = code;
};
process.on('SIGTERM', () => stop(0));
process.on('SIGINT', () => stop(0));

const url = await new Promise((resolve, reject) => {
  let seen = '';
  firefox.stderr.on('data', (d) => {
    if (seen === null) return;
    seen += d;
    const m = /WebDriver BiDi listening on (ws:\/\/\S+)/.exec(seen);
    if (m) {
      seen = null;
      resolve(m[1]);
    }
  });
  firefox.on('exit', (code) => reject(new Error(`Firefox ended with ${code}: ${seen}`)));
});

const socket = new WebSocket(`${url}/session`);
await new Promise((resolve, reject) => {
  socket.onopen = resolve;
  socket.onerror = () => reject(new Error(`no BiDi session at ${url}`));
});
socket.onmessage = (e) => process.stdout.write(`${e.data}\n`);
socket.onclose = () => stop(0);
firefox.on('exit', () => process.exit());

const lines = createInterface({ input: process.stdin });
lines.on('line', (line) => socket.send(line));
lines.on('close', () => stop(0));
process.stdout.write('{"type":"ready"}\n');
