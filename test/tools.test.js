import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createIdmDownloadTool,
  createIdmStatusTool,
  formatIdmStatus,
  formatSendResult,
} from '../lib/tools.js';

test('idm_download exposes a valid tool contract and IDM-first guidance', () => {
  const tool = createIdmDownloadTool({ defaultDirectory: 'D:\\Downloads' });
  assert.equal(tool.name, 'idm_download');
  assert.match(tool.description, /Internet Download Manager/);
  assert.match(tool.description, /instead of curl/i);
  assert.equal(tool.guidance.order, 'TOOLS_SDK');
  assert.match(tool.guidance.text, /use idm_download instead of curl/);
  assert.deepEqual(tool.parameters.required, ['url']);
  assert.equal(tool.parameters.additionalProperties, false);
  assert.equal(tool.parameters.properties.url.type, 'string');
  assert.equal(tool.parameters.properties.start.type, 'boolean');
  assert.equal(tool.output.schema.type, 'string');
  assert.deepEqual(tool.output.render({}, 'hello'), [{ type: 'text', text: 'hello' }]);
  assert.equal(tool.isConcurrencySafe, undefined);
});

test('idm_download rejects bad arguments before touching IDM', async () => {
  const tool = createIdmDownloadTool();
  const exec = { signal: new AbortController().signal };
  await assert.rejects(tool.execute({ url: 'file:///C:/secret.txt' }, exec), (error) => error.code === 'IDM_URL_UNSUPPORTED');
  await assert.rejects(tool.execute({ url: 'https://example.com/a.zip', filename: '..\\escape.zip' }, exec), (error) => error.code === 'IDM_FILENAME_INVALID');
  await assert.rejects(tool.execute({ url: 'https://example.com/a.zip', path: 7 }, exec), (error) => error.code === 'IDM_PATH_INVALID');
  const aborted = new AbortController();
  aborted.abort(new Error('cancelled'));
  await assert.rejects(tool.execute({ url: 'https://example.com/a.zip' }, { signal: aborted.signal }), /cancelled/);
});

test('presentCall redacts credentials from the displayed URL', () => {
  const tool = createIdmDownloadTool();
  const view = tool.presentCall({ url: 'https://user:secret@example.com/a.zip' });
  assert.equal(view.card, 'generic');
  assert.equal(view.kind, 'execute');
  assert.doesNotMatch(view.title, /secret|user:/);
  assert.match(view.title, /https:\/\/example\.com\/a\.zip/);
  assert.equal(view.rawInput.url, 'https://example.com/a.zip');
  assert.doesNotMatch(JSON.stringify(view), /secret|user:/);
});

test('idm_status exposes a no-argument tool contract', () => {
  const tool = createIdmStatusTool();
  assert.equal(tool.name, 'idm_status');
  assert.deepEqual(tool.parameters.properties, {});
  assert.match(tool.description, /installed or running/);
  assert.deepEqual(tool.presentCall(), {
    card: 'generic',
    title: 'Check Internet Download Manager',
    kind: 'read',
  });
});

test('formatSendResult shows target, version, and the not-finished caveat', () => {
  const text = formatSendResult({
    status: 'started',
    url: 'https://example.com/a.zip',
    directory: 'D:\\Downloads',
    filename: 'a.zip',
    idmPath: 'D:\\IDM\\IDMan.exe',
    source: 'registry',
    version: 'v6.43b18 Full',
    pid: 42,
  });
  assert.match(text, /Handed the download/);
  assert.match(text, /Save to: D:\\Downloads\\a\.zip/);
  assert.match(text, /v6\.43b18 Full/);
  assert.match(text, /does not wait for the download to finish/);

  const queued = formatSendResult({
    status: 'queued',
    url: 'https://example.com/a.zip',
    directory: 'D:\\Downloads',
    filename: null,
    idmPath: 'D:\\IDM\\IDMan.exe',
    source: 'config',
    version: null,
    pid: null,
  });
  assert.match(queued, /queue without starting/);
  assert.match(queued, /file name chosen by IDM/);
});

test('formatIdmStatus reports found and missing states', () => {
  const found = formatIdmStatus(
    { found: true, exePath: 'D:\\IDM\\IDMan.exe', source: 'registry', version: 'v6.43b18 Full' },
    true,
  );
  assert.match(found, /IDM installed: yes/);
  assert.match(found, /Running: yes/);
  assert.match(found, /Detected via: registry/);

  const missing = formatIdmStatus(
    {
      found: false,
      reason: 'Internet Download Manager (IDM) was not found.',
      checked: [{ source: 'registry', path: 'D:\\IDM\\IDMan.exe' }],
    },
    null,
  );
  assert.match(missing, /IDM installed: no/);
  assert.match(missing, /Checked:/);
  assert.match(missing, /set idmPath/);
});
