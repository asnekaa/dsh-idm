import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { win32 as path } from 'node:path';
import test from 'node:test';
import { IdmError } from '../lib/errors.js';
import {
  buildIdmArgs,
  commonIdmPaths,
  detectIdm,
  detectIdmAsync,
  expandPath,
  isIdmRunning,
  launchIdm,
  normalizeConfig,
  parseRegistryValue,
  redactUrl,
  resolveDownloadDirectory,
  sendToIdm,
  validateDownloadUrl,
  validateFilename,
} from '../lib/idm.js';

const HOME = 'C:\\Users\\fish';
const BASE_ENV = { USERPROFILE: HOME };

class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.pid = 4242;
    this.unrefed = false;
    this.killed = false;
  }

  unref() {
    this.unrefed = true;
  }

  kill() {
    this.killed = true;
    return true;
  }
}

test('normalizeConfig accepts missing values and rejects non-string fields', () => {
  assert.deepEqual(normalizeConfig(undefined), { idmPath: '', defaultDirectory: '', guardShellDownloads: true });
  assert.deepEqual(normalizeConfig({ idmPath: '  D:\\IDM\\IDMan.exe  ', defaultDirectory: ' D:\\DL ' }), {
    idmPath: 'D:\\IDM\\IDMan.exe',
    defaultDirectory: 'D:\\DL',
    guardShellDownloads: true,
  });
  assert.equal(normalizeConfig({ guardShellDownloads: false }).guardShellDownloads, false);
  assert.throws(() => normalizeConfig({ idmPath: 123 }), (error) => error.code === 'IDM_CONFIG_INVALID');
  assert.throws(() => normalizeConfig({ guardShellDownloads: 'no' }), (error) => error.code === 'IDM_CONFIG_INVALID');
  assert.throws(() => normalizeConfig('bad'), (error) => error.code === 'IDM_CONFIG_INVALID');
});

test('parseRegistryValue reads the requested REG_SZ value only', () => {
  const output = [
    '',
    'HKEY_CURRENT_USER\\Software\\DownloadManager',
    '    idmvers    REG_SZ    v6.43b18 Full',
    '    ExePath    REG_SZ    D:\\Application\\Internet Download Manager\\IDMan.exe',
    '',
  ].join('\r\n');
  assert.equal(parseRegistryValue(output, 'ExePath'), 'D:\\Application\\Internet Download Manager\\IDMan.exe');
  assert.equal(parseRegistryValue(output, 'idmvers'), 'v6.43b18 Full');
  assert.equal(parseRegistryValue(output, 'Missing'), undefined);
  assert.equal(parseRegistryValue('    ExePath    REG_SZ    ', 'ExePath'), undefined);
});

test('expandPath expands percent variables and a leading tilde', () => {
  const env = { ...BASE_ENV, DOWNLOADS: 'D:\\Incoming' };
  assert.equal(expandPath('%DOWNLOADS%\\clips', env), 'D:\\Incoming\\clips');
  assert.equal(expandPath('~\\clips', env), 'C:\\Users\\fish\\clips');
  assert.equal(expandPath('~', env), HOME);
  assert.equal(expandPath('%MISSING%\\clips', env), '%MISSING%\\clips');
});

test('detectIdm uses an existing configured path strictly', () => {
  const configured = 'D:\\IDM\\IDMan.exe';
  const exists = (candidate) => candidate === configured || candidate === 'C:\\Registry\\IDMan.exe';
  const readRegistryValue = (name) => (name === 'idmvers' ? 'v6.43b18 Full' : 'C:\\Registry\\IDMan.exe');

  const found = detectIdm({ idmPath: configured }, { env: BASE_ENV, existsSync: exists, readRegistryValue });
  assert.equal(found.found, true);
  assert.equal(found.exePath, configured);
  assert.equal(found.source, 'config');
  assert.equal(found.version, 'v6.43b18 Full');

  const missing = detectIdm({ idmPath: 'D:\\Wrong\\IDMan.exe' }, { env: BASE_ENV, existsSync: exists, readRegistryValue });
  assert.equal(missing.found, false);
  assert.match(missing.reason, /configured idmPath does not exist/i);
  assert.equal(missing.checked.length, 1);
});

test('detectIdm falls back from IDM_PATH to the registry and common folders', () => {
  const registryExe = 'D:\\Application\\Internet Download Manager\\IDMan.exe';
  const registry = (name) => (name === 'idmvers' ? 'v6.43b18 Full' : registryExe);

  const byEnv = detectIdm({}, {
    env: { ...BASE_ENV, IDM_PATH: 'E:\\Tools\\IDM\\IDMan.exe' },
    existsSync: (candidate) => candidate === 'E:\\Tools\\IDM\\IDMan.exe',
    readRegistryValue: registry,
  });
  assert.equal(byEnv.source, 'IDM_PATH');
  assert.equal(byEnv.exePath, 'E:\\Tools\\IDM\\IDMan.exe');

  const byRegistry = detectIdm({}, {
    env: BASE_ENV,
    existsSync: (candidate) => candidate === registryExe,
    readRegistryValue: registry,
  });
  assert.equal(byRegistry.source, 'registry');
  assert.equal(byRegistry.exePath, registryExe);
  assert.equal(byRegistry.version, 'v6.43b18 Full');

  const common = commonIdmPaths({ USERPROFILE: HOME })[0];
  const byCommon = detectIdm({}, {
    env: BASE_ENV,
    existsSync: (candidate) => candidate === common,
    readRegistryValue: () => undefined,
  });
  assert.equal(byCommon.source, 'common location');
  assert.equal(byCommon.exePath, path.normalize(common));

  const absent = detectIdm({}, { env: BASE_ENV, existsSync: () => false, readRegistryValue: () => undefined });
  assert.equal(absent.found, false);
  assert.ok(absent.checked.length >= 2);
});

test('detectIdmAsync reads the registry without blocking and applies the same precedence', async () => {
  const registryExe = 'D:\\Application\\Internet Download Manager\\IDMan.exe';
  const readRegistryValue = async (name) => (name === 'idmvers' ? 'v6.43b18 Full' : registryExe);
  const found = await detectIdmAsync({}, {
    env: BASE_ENV,
    existsSync: (candidate) => candidate === registryExe,
    readRegistryValue,
  });
  assert.equal(found.found, true);
  assert.equal(found.source, 'registry');
  assert.equal(found.exePath, registryExe);
  assert.equal(found.version, 'v6.43b18 Full');

  const missing = await detectIdmAsync({ idmPath: 'D:\\Wrong\\IDMan.exe' }, {
    env: BASE_ENV,
    existsSync: () => false,
    readRegistryValue,
  });
  assert.equal(missing.found, false);
  assert.match(missing.reason, /configured idmPath does not exist/i);
});

test('resolveDownloadDirectory handles defaults, relative paths, absolute paths, tilde, and config', () => {
  assert.equal(resolveDownloadDirectory(undefined, {}, BASE_ENV), 'C:\\Users\\fish\\Downloads');
  assert.equal(resolveDownloadDirectory('clips', {}, BASE_ENV), 'C:\\Users\\fish\\Downloads\\clips');
  assert.equal(resolveDownloadDirectory('D:\\Incoming\\clips', {}, BASE_ENV), 'D:\\Incoming\\clips');
  assert.equal(resolveDownloadDirectory('~\\clips', {}, BASE_ENV), 'C:\\Users\\fish\\clips');
  assert.equal(resolveDownloadDirectory(undefined, { defaultDirectory: 'D:\\Downloads' }, BASE_ENV), 'D:\\Downloads');
  assert.equal(resolveDownloadDirectory('clips', { defaultDirectory: 'D:\\Downloads' }, BASE_ENV), 'D:\\Downloads\\clips');
  assert.equal(resolveDownloadDirectory(undefined, { defaultDirectory: 'saved' }, BASE_ENV), 'C:\\Users\\fish\\saved');
  assert.throws(() => resolveDownloadDirectory(42, {}, BASE_ENV), (error) => error.code === 'IDM_PATH_INVALID');
  assert.throws(() => resolveDownloadDirectory('..\\escape', {}, BASE_ENV), (error) => error.code === 'IDM_PATH_INVALID');
  assert.throws(() => resolveDownloadDirectory('clips\\..\\..\\escape', {}, BASE_ENV), (error) => error.code === 'IDM_PATH_INVALID');
  assert.throws(() => resolveDownloadDirectory('..', { defaultDirectory: 'D:\\Downloads' }, BASE_ENV), (error) => error.code === 'IDM_PATH_INVALID');
});

test('validateFilename trims outer spaces and rejects path separators, reserved names, and trailing dots', () => {
  assert.equal(validateFilename(undefined), undefined);
  assert.equal(validateFilename('  report final.pdf  '), 'report final.pdf');
  for (const bad of ['', '   ', '..\\escape.zip', 'folder/name.zip', 'a:b.zip', 'what?.zip', 'CON', 'nul.txt', 'com1.log', 'CON .txt', 'aux .zip', 'trailing.']) {
    assert.throws(() => validateFilename(bad), (error) => error.code === 'IDM_FILENAME_INVALID', bad);
  }
  assert.throws(() => validateFilename(7), (error) => error.code === 'IDM_FILENAME_INVALID');
});

test('validateDownloadUrl accepts http, https, and ftp only and hides credentials', () => {
  assert.deepEqual(validateDownloadUrl('  https://example.com/a.zip  '), {
    url: 'https://example.com/a.zip',
    displayUrl: 'https://example.com/a.zip',
  });
  assert.equal(validateDownloadUrl('ftp://example.com/a.zip').url, 'ftp://example.com/a.zip');
  assert.equal(redactUrl('https://user:secret@example.com/a.zip'), 'https://example.com/a.zip');
  assert.equal(redactUrl('not a url'), 'not a url');
  for (const bad of [undefined, '', '   ', 'file:///C:/secret.txt', 'javascript:alert(1)', 'not a url', 'https://example.com/a\nb']) {
    assert.throws(() => validateDownloadUrl(bad), IdmError, String(bad));
  }
});

test('buildIdmArgs uses silent mode and only queues when start is false', () => {
  assert.deepEqual(
    buildIdmArgs({ url: 'https://example.com/a.zip', directory: 'D:\\DL', filename: 'a.zip', start: true }),
    ['/d', 'https://example.com/a.zip', '/p', 'D:\\DL', '/f', 'a.zip', '/n'],
  );
  assert.deepEqual(
    buildIdmArgs({ url: 'https://example.com/a.zip', directory: 'D:\\DL', start: false }),
    ['/d', 'https://example.com/a.zip', '/p', 'D:\\DL', '/n', '/a'],
  );
  assert.ok(!buildIdmArgs({ url: 'https://example.com/a.zip', directory: 'D:\\DL', start: true }).includes('/q'));
});

test('launchIdm resolves after spawn and rejects spawn errors', async () => {
  const child = new FakeChild();
  let captured;
  const spawn = (exePath, args, options) => {
    captured = { exePath, args, options };
    queueMicrotask(() => child.emit('spawn'));
    return child;
  };
  const result = await launchIdm('D:\\IDM\\IDMan.exe', ['/d', 'https://example.com'], { spawn });
  assert.deepEqual(result, { pid: 4242 });
  assert.equal(child.unrefed, true);
  assert.equal(captured.options.detached, true);
  assert.deepEqual(captured.args, ['/d', 'https://example.com']);

  const failingChild = new FakeChild();
  const failingSpawn = () => {
    queueMicrotask(() => failingChild.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })));
    return failingChild;
  };
  await assert.rejects(
    launchIdm('D:\\Missing\\IDMan.exe', [], { spawn: failingSpawn }),
    (error) => error instanceof IdmError && error.code === 'IDM_LAUNCH_FAILED' && /ENOENT/.test(error.message),
  );
  assert.equal(failingChild.unrefed, true);
});

test('launchIdm times out when the process never reports spawn or error', async () => {
  const child = new FakeChild();
  await assert.rejects(
    launchIdm('D:\\IDM\\IDMan.exe', [], { spawn: () => child, timeoutMs: 20 }),
    (error) => error instanceof IdmError && error.code === 'IDM_LAUNCH_FAILED' && /Timed out/.test(error.message),
  );
  assert.equal(child.killed, true);
  assert.equal(child.unrefed, true);
});

test('isIdmRunning parses tasklist output and tolerates failures', async () => {
  const running = async () => ({ stdout: '"IDMan.exe","46240","Console","1","38,000 K"\r\n' });
  const absent = async () => ({ stdout: 'INFO: No tasks are running which match the specified criteria.\r\n' });
  const broken = async () => {
    throw new Error('tasklist unavailable');
  };
  assert.equal(await isIdmRunning({ execFile: running }), true);
  assert.equal(await isIdmRunning({ execFile: absent }), false);
  assert.equal(await isIdmRunning({ execFile: broken }), null);
});

test('sendToIdm validates, creates the folder, and hands the URL to the configured IDM', async () => {
  const exePath = 'D:\\IDM\\IDMan.exe';
  const calls = { mkdir: [], spawn: null };
  const child = new FakeChild();
  const readRegistryValue = (name) => (name === 'idmvers' ? 'v6.43b18 Full' : undefined);
  const spawn = (exe, args, options) => {
    calls.spawn = { exe, args, options };
    queueMicrotask(() => child.emit('spawn'));
    return child;
  };
  const result = await sendToIdm(
    { url: 'https://example.com/a.zip', path: 'clips', filename: 'a.zip', start: true },
    { idmPath: exePath },
    {
      platform: 'win32',
      env: BASE_ENV,
      existsSync: (candidate) => candidate === exePath,
      readRegistryValue,
      mkdirSync: (directory, options) => calls.mkdir.push({ directory, options }),
      spawn,
      resolveTaskId: async () => 4242,
    },
  );
  assert.equal(result.status, 'started');
  assert.equal(result.id, 4242);
  assert.equal(result.url, 'https://example.com/a.zip');
  assert.equal(result.directory, 'C:\\Users\\fish\\Downloads\\clips');
  assert.equal(result.filename, 'a.zip');
  assert.equal(result.idmPath, exePath);
  assert.equal(result.version, 'v6.43b18 Full');
  assert.equal(result.pid, 4242);
  assert.deepEqual(calls.mkdir, [{ directory: 'C:\\Users\\fish\\Downloads\\clips', options: { recursive: true } }]);
  assert.equal(calls.spawn.exe, exePath);
  assert.deepEqual(calls.spawn.args, ['/d', 'https://example.com/a.zip', '/p', 'C:\\Users\\fish\\Downloads\\clips', '/f', 'a.zip', '/n']);
});

test('sendToIdm queues with /a and reports a missing IDM or directory failure', async () => {
  const exePath = 'D:\\IDM\\IDMan.exe';
  const baseDeps = {
    platform: 'win32',
    env: BASE_ENV,
    existsSync: (candidate) => candidate === exePath,
    readRegistryValue: () => undefined,
  };
  const child = new FakeChild();
  let args;
  const result = await sendToIdm(
    { url: 'https://example.com/a.zip', filename: 'a.zip', start: false },
    { idmPath: exePath },
    {
      ...baseDeps,
      mkdirSync: () => {},
      spawn: (_exe, received) => {
        args = received;
        queueMicrotask(() => child.emit('spawn'));
        return child;
      },
      resolveTaskId: async () => 4243,
    },
  );
  assert.equal(result.status, 'queued');
  assert.equal(result.id, 4243);
  assert.equal(args.at(-1), '/a');

  await assert.rejects(
    sendToIdm({ url: 'https://example.com/a.zip' }, { idmPath: exePath }, { ...baseDeps, existsSync: () => false }),
    (error) => error instanceof IdmError && error.code === 'IDM_NOT_FOUND' && /idmPath/.test(error.message),
  );
  await assert.rejects(
    sendToIdm(
      { url: 'https://example.com/a.zip' },
      { idmPath: exePath },
      {
        ...baseDeps,
        mkdirSync: () => {
          throw new Error('EACCES');
        },
      },
    ),
    (error) => error instanceof IdmError && error.code === 'IDM_DIRECTORY_FAILED' && /EACCES/.test(error.message),
  );
  await assert.rejects(
    sendToIdm({ url: 'https://example.com/a.zip' }, { idmPath: exePath }, { ...baseDeps, platform: 'linux' }),
    (error) => error instanceof IdmError && error.code === 'IDM_UNSUPPORTED_PLATFORM',
  );
  await assert.rejects(
    sendToIdm({ url: 'https://example.com/a.zip', start: 'yes' }, { idmPath: exePath }, baseDeps),
    (error) => error instanceof IdmError && error.code === 'IDM_REQUEST_INVALID',
  );
});

test('sendToIdm captures existing task ids before spawning and matches the new task by URL', async () => {
  const exePath = 'D:\\IDM\\IDMan.exe';
  const url = 'https://example.com/new-file.zip';
  const events = [];
  let regCalls = 0;
  const child = new FakeChild();
  const execFile = async (file, args) => {
    if (String(file).toLowerCase().includes('reg')) {
      regCalls += 1;
      events.push(`reg-${regCalls}`);
      return {
        stdout: [
          'HKEY_CURRENT_USER\\Software\\DownloadManager',
          'HKEY_CURRENT_USER\\Software\\DownloadManager\\229',
          ...(regCalls > 1 ? ['HKEY_CURRENT_USER\\Software\\DownloadManager\\300'] : []),
        ].join('\r\n'),
      };
    }
    events.push('powershell');
    return {
      stdout: JSON.stringify({
        id: 300,
        status: 'downloading',
        statusCode: 1,
        url,
        fileName: 'new-file.zip',
        savePath: null,
        downloaded: 0,
        totalSize: 0,
        speed: null,
        dateAdded: null,
        lastResult: null,
      }),
    };
  };
  const spawn = () => {
    events.push('spawn');
    queueMicrotask(() => child.emit('spawn'));
    return child;
  };
  const result = await sendToIdm(
    { url, filename: 'new-file.zip' },
    { idmPath: exePath },
    {
      platform: 'win32',
      env: BASE_ENV,
      existsSync: (candidate) => candidate === exePath,
      readRegistryValue: () => undefined,
      mkdirSync: () => {},
      spawn,
      execFile,
      taskLookupTimeoutMs: 500,
    },
  );
  assert.equal(result.id, 300);
  assert.equal(events[0], 'reg-1');
  assert.ok(events.indexOf('spawn') > 0, 'existing ids must be listed before spawn');
  assert.ok(events.indexOf('spawn') < events.indexOf('powershell'));
});
