import http from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sendToIdm } from '../lib/idm.js';

const FILE_NAME = 'dsh-idm-smoke.txt';
const MARKER = `dsh-idm smoke test ${new Date().toISOString()}`;
const TIMEOUT_MS = 60000;

/**
 * Real end-to-end check: serve a tiny file on localhost, hand it to the installed IDM,
 * wait for IDM to finish writing it, compare its contents, then remove the test folder.
 * This intentionally creates one completed download entry in IDM's own list.
 */
async function main() {
  const server = http.createServer((request, response) => {
    if (request.url === `/${FILE_NAME}`) {
      response.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Length': Buffer.byteLength(MARKER),
      });
      response.end(MARKER);
      return;
    }
    response.writeHead(404, { 'Content-Type': 'text/plain' });
    response.end('not found');
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('HTTP server has no TCP port');
  const directory = await mkdtemp(join(tmpdir(), 'dsh-idm-smoke-'));
  const target = join(directory, FILE_NAME);
  try {
    const result = await sendToIdm({
      url: `http://127.0.0.1:${address.port}/${FILE_NAME}`,
      path: directory,
      filename: FILE_NAME,
      start: true,
    });
    console.log(`Handed to IDM: ${result.idmPath}`);
    console.log(`URL: ${result.url}`);
    console.log(`Waiting for IDM to write ${target} ...`);

    const deadline = Date.now() + TIMEOUT_MS;
    let downloaded = false;
    while (Date.now() < deadline) {
      try {
        const text = await readFile(target, 'utf8');
        if (text === MARKER) {
          downloaded = true;
          break;
        }
      } catch {
        // Not written yet; keep polling until the deadline.
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (!downloaded) {
      throw new Error(`IDM did not finish the test download within ${TIMEOUT_MS / 1000}s. Expected: ${target}`);
    }
    console.log('SMOKE OK: IDM downloaded the file and its contents match.');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(`SMOKE FAILED: ${error.message}`);
  process.exitCode = 1;
});
