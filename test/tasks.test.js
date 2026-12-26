import assert from 'node:assert/strict';
import test from 'node:test';
import { IdmError } from '../lib/errors.js';
import {
  getIdmTask,
  listIdmTasks,
  listTaskIds,
  normalizeTask,
  parseTaskId,
  verifyTaskFile,
  waitForNewTaskId,
} from '../lib/tasks.js';
import {
  createIdmListTool,
  createIdmProgressTool,
  formatBytes,
  formatDuration,
  formatTaskLine,
  formatTaskList,
  formatTaskProgress,
} from '../lib/tools.js';

const SAMPLE = {
  id: 229,
  status: 'downloading',
  statusCode: 1,
  url: 'https://example.com/Qwen3.5-9B-Q4_K_M.gguf',
  fileName: 'Qwen3.5-9B-Q4_K_M.gguf',
  savePath: 'D:\\下载\\Qwen3.5-9B-GGUF\\Qwen3.5-9B-Q4_K_M.gguf',
  downloaded: 429883544,
  totalSize: 5680522464,
  speed: 15655545,
  dateAdded: 'Dec 20 21:13:22 2026',
  lastResult: null,
};

function fakeExec(stdout, capture) {
  return async (file, args) => {
    if (capture) capture.push({ file, args });
    return { stdout: typeof stdout === 'function' ? stdout(file, args) : stdout };
  };
}

test('normalizeTask computes progress, speed, and remaining time', () => {
  const task = normalizeTask(SAMPLE);
  assert.equal(task.status, 'downloading');
  assert.equal(task.progressPercent, 7.6);
  assert.equal(task.speed, 15655545);
  assert.equal(task.remainingSeconds, Math.ceil((5680522464 - 429883544) / 15655545));

  const done = normalizeTask({ ...SAMPLE, status: 'completed', statusCode: 3, downloaded: 5680522464, speed: 999 });
  assert.equal(done.progressPercent, 100);
  assert.equal(done.speed, null);
  assert.equal(done.remainingSeconds, null);

  const queued = normalizeTask({ id: 230, status: 'queued', statusCode: null, downloaded: null, totalSize: null });
  assert.equal(queued.downloaded, 0);
  assert.equal(queued.totalSize, 0);
  assert.equal(queued.progressPercent, null);
  assert.equal(queued.speed, null);
  assert.equal(queued.remainingSeconds, null);
});

test('parseTaskId accepts positive integers and rejects everything else', () => {
  assert.equal(parseTaskId(229), 229);
  assert.equal(parseTaskId(' 229 '), 229);
  for (const bad of [0, -1, 1.5, 'abc', '', null, undefined, true]) {
    assert.throws(() => parseTaskId(bad), (error) => error instanceof IdmError && error.code === 'IDM_TASK_ID_INVALID');
  }
});

test('listIdmTasks runs the PowerShell helper and returns tasks newest first', async () => {
  const calls = [];
  const stdout = JSON.stringify([
    { ...SAMPLE, id: 101 },
    { ...SAMPLE, id: 300, status: 'completed', statusCode: 3, speed: null },
  ]);
  const tasks = await listIdmTasks({ platform: 'win32', powershellPath: 'powershell.exe', execFile: fakeExec(stdout, calls) });
  assert.deepEqual(tasks.map((task) => task.id), [300, 101]);
  assert.equal(calls[0].file, 'powershell.exe');
  assert.ok(calls[0].args.includes('-File'));
  assert.ok(!calls[0].args.includes('-Id'));
  assert.equal(tasks[0].status, 'completed');
});

test('getIdmTask requests one id and reports missing or invalid tasks', async () => {
  const calls = [];
  const task = await getIdmTask('229', {
    platform: 'win32',
    powershellPath: 'powershell.exe',
    execFile: fakeExec(JSON.stringify(SAMPLE), calls),
  });
  assert.equal(task.id, 229);
  assert.deepEqual(calls[0].args.slice(-2), ['-Id', '229']);

  await assert.rejects(
    getIdmTask(999, { platform: 'win32', powershellPath: 'powershell.exe', execFile: fakeExec('{"error":"not_found"}') }),
    (error) => error instanceof IdmError && error.code === 'IDM_TASK_NOT_FOUND',
  );
  await assert.rejects(
    getIdmTask('x', { platform: 'win32', powershellPath: 'powershell.exe', execFile: fakeExec('{}') }),
    (error) => error instanceof IdmError && error.code === 'IDM_TASK_ID_INVALID',
  );
  await assert.rejects(
    listIdmTasks({ platform: 'linux' }),
    (error) => error instanceof IdmError && error.code === 'IDM_UNSUPPORTED_PLATFORM',
  );
});

test('listIdmTasks wraps PowerShell failures and bad JSON as IdmError', async () => {
  const broken = async () => {
    throw new Error('powershell exploded');
  };
  await assert.rejects(
    listIdmTasks({ platform: 'win32', powershellPath: 'powershell.exe', execFile: broken }),
    (error) => error instanceof IdmError && error.code === 'IDM_TASK_READ_FAILED' && /powershell exploded/.test(error.message),
  );
  await assert.rejects(
    listIdmTasks({ platform: 'win32', powershellPath: 'powershell.exe', execFile: fakeExec('not json') }),
    (error) => error instanceof IdmError && error.code === 'IDM_TASK_READ_FAILED',
  );
});

test('listTaskIds parses the registry subkey listing', async () => {
  const out = [
    '',
    'HKEY_CURRENT_USER\\Software\\DownloadManager',
    '    ExePath    REG_SZ    D:\\IDM\\IDMan.exe',
    'HKEY_CURRENT_USER\\Software\\DownloadManager\\229',
    'HKEY_CURRENT_USER\\Software\\DownloadManager\\ChList',
    '',
  ].join('\r\n');
  const ids = await listTaskIds({ platform: 'win32', execFile: fakeExec(out) });
  assert.deepEqual(ids, [229]);
  assert.equal(await listTaskIds({ platform: 'linux' }), null);
  const broken = async () => {
    throw new Error('reg unavailable');
  };
  assert.equal(await listTaskIds({ platform: 'win32', execFile: broken }), null);
});

test('waitForNewTaskId finds a newly created task and matches its URL', async () => {
  let polls = 0;
  const regOut = () => {
    polls += 1;
    const keys = polls < 2 ? ['\\229'] : ['\\229', '\\230', '\\231'];
    return ['HKEY_CURRENT_USER\\Software\\DownloadManager', ...keys.map((k) => `HKEY_CURRENT_USER\\Software\\DownloadManager${k}`)].join('\r\n');
  };
  const task231 = { ...SAMPLE, id: 231, url: 'http://127.0.0.1:5901/slow.bin' };
  const task230 = { ...SAMPLE, id: 230, url: 'http://127.0.0.1:5901/other.bin' };
  const execFile = async (file, args) => {
    if (String(file).toLowerCase().includes('reg')) return { stdout: regOut() };
    const id = Number(args.at(-1));
    return { stdout: JSON.stringify(id === 231 ? task231 : task230) };
  };
  const id = await waitForNewTaskId([229], {
    url: 'http://127.0.0.1:5901/slow.bin',
    timeoutMs: 2000,
    intervalMs: 10,
    platform: 'win32',
    powershellPath: 'powershell.exe',
    execFile,
  });
  assert.equal(id, 231);
});

test('waitForNewTaskId never returns a task whose URL does not match', async () => {
  const other = { ...SAMPLE, id: 231, url: 'http://127.0.0.1:5901/other.bin' };
  const execFile = async (file, args) => {
    if (String(file).toLowerCase().includes('reg')) {
      return {
        stdout: [
          'HKEY_CURRENT_USER\\Software\\DownloadManager',
          'HKEY_CURRENT_USER\\Software\\DownloadManager\\229',
          'HKEY_CURRENT_USER\\Software\\DownloadManager\\231',
        ].join('\r\n'),
      };
    }
    return { stdout: JSON.stringify(other) };
  };
  const id = await waitForNewTaskId([229], {
    url: 'http://127.0.0.1:5901/this-one.bin',
    timeoutMs: 60,
    intervalMs: 10,
    platform: 'win32',
    powershellPath: 'powershell.exe',
    execFile,
  });
  assert.equal(id, null);
});

test('byte and duration formatting', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(1536), '1.50 KB');
  assert.equal(formatBytes(429883544), '410 MB');
  assert.equal(formatBytes(5680522464), '5.29 GB');
  assert.equal(formatBytes(undefined), 'unknown');
  assert.equal(formatDuration(0), '0s');
  assert.equal(formatDuration(45), '45s');
  assert.equal(formatDuration(125), '2m 5s');
  assert.equal(formatDuration(3725), '1h 2m');
});

test('verifyTaskFile checks existence and size for completed tasks', () => {
  const completed = normalizeTask({ ...SAMPLE, status: 'completed', statusCode: 3, downloaded: 5680522464 });
  const matching = verifyTaskFile(completed, { statSync: () => ({ isFile: () => true, size: 5680522464 }) });
  assert.equal(matching.fileExists, true);
  assert.equal(matching.fileSizeOnDisk, 5680522464);
  assert.equal(matching.fileSizeMatches, true);
  assert.equal(matching.verified, true);
  assert.match(formatTaskProgress(matching), /File check: present.*size matches/);

  const wrongSize = verifyTaskFile(completed, { statSync: () => ({ isFile: () => true, size: 123 }) });
  assert.equal(wrongSize.fileExists, true);
  assert.equal(wrongSize.fileSizeMatches, false);
  assert.equal(wrongSize.verified, false);
  assert.match(formatTaskLine(wrongSize), /\[file size mismatch\]/);
  assert.match(formatTaskProgress(wrongSize), /File check: size mismatch/);

  const missing = verifyTaskFile(completed, {
    statSync: () => {
      throw new Error('ENOENT');
    },
  });
  assert.equal(missing.fileExists, false);
  assert.equal(missing.verified, false);
  assert.match(formatTaskLine(missing), /\[file missing on disk\]/);
  assert.match(formatTaskProgress(missing), /File check: file not found on disk/);

  const downloading = verifyTaskFile(normalizeTask(SAMPLE), { statSync: () => ({ isFile: () => true, size: 1 }) });
  assert.equal(downloading.verified, null);
});

test('task formatting for list and progress output', () => {
  const task = normalizeTask(SAMPLE);
  const line = formatTaskLine(task);
  assert.match(line, /#229/);
  assert.match(line, /downloading/);
  assert.match(line, /Qwen3\.5-9B-Q4_K_M\.gguf/);
  assert.match(line, /7\.6%/);
  assert.match(line, /14\.9 MB\/s/);
  assert.match(line, /ETA/);
  assert.match(line, /D:\\下载/);

  const list = formatTaskList([task], { total: 3, totalAll: 5, status: 'downloading' });
  assert.match(list, /showing 1 of 3/);
  assert.match(list, /2 more not shown/);

  const progress = formatTaskProgress(task);
  assert.match(progress, /Task #229/);
  assert.match(progress, /Status: downloading/);
  assert.match(progress, /Downloaded: 410 MB \/ 5\.29 GB \(7\.6%\)/);
  assert.match(progress, /Speed: 14\.9 MB\/s/);
  assert.match(progress, /Remaining: /);
  assert.match(progress, /Save to: D:\\下载/);

  const failed = normalizeTask({
    ...SAMPLE,
    status: 'failed',
    statusCode: 0,
    downloaded: 0,
    totalSize: null,
    speed: null,
    lastResult: 'Cannot connect to server',
  });
  assert.match(formatTaskProgress(failed), /Last message: Cannot connect to server/);
  assert.match(formatTaskLine(failed), /error: Cannot connect to server/);
  assert.equal(formatTaskList([], { total: 0, totalAll: 0, status: 'all' }), 'No IDM download tasks found.');
});

test('idm_list and idm_progress tool contracts and execution', async () => {
  const listTool = createIdmListTool({
    platform: 'win32',
    powershellPath: 'powershell.exe',
    execFile: fakeExec(JSON.stringify([
      { ...SAMPLE, id: 101, status: 'failed', statusCode: 0, speed: null, lastResult: 'boom' },
      { ...SAMPLE, id: 300, status: 'completed', statusCode: 3, speed: null, downloaded: 5680522464 },
      { ...SAMPLE, id: 301, status: 'downloading', statusCode: 1 },
    ])),
  });
  assert.equal(listTool.name, 'idm_list');
  assert.deepEqual(listTool.parameters.properties.status.enum, ['all', 'downloading', 'queued', 'completed', 'stopped', 'failed']);
  const allText = await listTool.execute({ status: 'all', limit: 2 }, { signal: new AbortController().signal });
  assert.match(allText, /showing 2 of 3/);
  assert.match(allText, /1 more not shown/);
  const failedText = await listTool.execute({ status: 'failed' }, { signal: new AbortController().signal });
  assert.match(failedText, /#101/);
  assert.doesNotMatch(failedText, /#300/);
  const emptyText = await listTool.execute({ status: 'queued' }, { signal: new AbortController().signal });
  assert.match(emptyText, /No IDM download tasks with status "queued"/);
  await assert.rejects(listTool.execute({ status: 'bogus' }, {}), (error) => error.code === 'IDM_REQUEST_INVALID');
  await assert.rejects(listTool.execute({ limit: 0 }, {}), (error) => error.code === 'IDM_REQUEST_INVALID');
  assert.match(listTool.presentCall({ status: 'failed' }).title, /failed/);

  const progressTool = createIdmProgressTool({
    platform: 'win32',
    powershellPath: 'powershell.exe',
    execFile: fakeExec(JSON.stringify(SAMPLE)),
  });
  assert.equal(progressTool.name, 'idm_progress');
  assert.deepEqual(progressTool.parameters.required, ['id']);
  const progressText = await progressTool.execute({ id: '229' }, { signal: new AbortController().signal });
  assert.match(progressText, /Task #229/);
  assert.match(progressTool.presentCall({ id: 229 }).title, /#229/);
});
