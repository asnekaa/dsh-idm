import { execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { win32 as path } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { IdmError } from './errors.js';

const execFileAsync = promisify(execFile);
const SCRIPT = fileURLToPath(new URL('./idm-tasks.ps1', import.meta.url));
const REG_ROOT = 'HKCU\\Software\\DownloadManager';

/** PowerShell executable: the built-in Windows PowerShell, or the one on PATH. */
export function powershellPath(env = process.env) {
  const root = env.SystemRoot || env.WINDIR || 'C:\\Windows';
  const full = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return existsSync(full) ? full : 'powershell.exe';
}

function parseJson(text) {
  const clean = String(text ?? '').replace(/^\uFEFF/, '').trim();
  if (!clean) return undefined;
  try {
    return JSON.parse(clean);
  } catch (error) {
    throw new IdmError('Could not parse the download list returned by IDM.', 'IDM_TASK_READ_FAILED', { cause: error });
  }
}

/**
 * Turn one raw PowerShell task object into the public shape.
 * @param {any} raw
 */
export function normalizeTask(raw) {
  const downloaded = Number.isFinite(raw?.downloaded) ? Math.max(0, Number(raw.downloaded)) : 0;
  const totalSize = Number.isFinite(raw?.totalSize) ? Math.max(0, Number(raw.totalSize)) : 0;
  const status = typeof raw?.status === 'string' ? raw.status : 'unknown';
  const speed = status === 'downloading' && Number.isFinite(raw?.speed) && raw.speed > 0 ? Number(raw.speed) : null;
  const progressPercent = totalSize > 0
    ? Math.min(100, Math.round((downloaded / totalSize) * 1000) / 10)
    : null;
  const remainingSeconds = status === 'downloading' && speed !== null && totalSize > downloaded
    ? Math.ceil((totalSize - downloaded) / speed)
    : null;
  return {
    id: Number(raw?.id),
    status,
    statusCode: raw?.statusCode ?? null,
    url: typeof raw?.url === 'string' && raw.url ? raw.url : null,
    fileName: typeof raw?.fileName === 'string' && raw.fileName ? raw.fileName : null,
    savePath: typeof raw?.savePath === 'string' && raw.savePath ? raw.savePath : null,
    downloaded,
    totalSize,
    speed,
    progressPercent,
    remainingSeconds,
    dateAdded: typeof raw?.dateAdded === 'string' && raw.dateAdded ? raw.dateAdded : null,
    lastResult: typeof raw?.lastResult === 'string' && raw.lastResult ? raw.lastResult : null,
  };
}

async function queryTasks(deps, id) {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'win32') {
    throw new IdmError('IDM download tasks can only be read on Windows.', 'IDM_UNSUPPORTED_PLATFORM');
  }
  const exec = deps.execFile ?? execFileAsync;
  const ps = deps.powershellPath ?? powershellPath(deps.env ?? process.env);
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT];
  if (id !== undefined) args.push('-Id', String(id));
  try {
    const { stdout } = await exec(ps, args, {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
      maxBuffer: 8 * 1024 * 1024,
    });
    return parseJson(stdout);
  } catch (error) {
    if (error instanceof IdmError) throw error;
    throw new IdmError(
      `Could not read IDM's download list through PowerShell: ${error.message}`,
      'IDM_TASK_READ_FAILED',
      { cause: error },
    );
  }
}

/**
 * Check the completed file on disk: existence and size against IDM's total size.
 * @param {ReturnType<typeof normalizeTask>} task
 * @param {{ statSync?: typeof statSync }} [deps]
 */
export function verifyTaskFile(task, deps = {}) {
  const stat = deps.statSync ?? statSync;
  let stats = null;
  if (typeof task.savePath === 'string' && task.savePath !== '') {
    try {
      stats = stat(task.savePath);
    } catch {
      stats = null;
    }
  }
  const fileExists = stats !== null && (typeof stats.isFile !== 'function' || stats.isFile());
  const fileSizeOnDisk = fileExists && Number.isFinite(stats.size) ? stats.size : null;
  const fileSizeMatches = fileExists && fileSizeOnDisk !== null && task.totalSize > 0
    ? fileSizeOnDisk === task.totalSize
    : null;
  const verified = task.status === 'completed'
    ? Boolean(fileExists && (task.totalSize <= 0 || fileSizeMatches === true))
    : null;
  return { ...task, fileExists, fileSizeOnDisk, fileSizeMatches, verified };
}

/**
 * List every IDM download task, newest first.
 * @param {{ platform?: NodeJS.Platform, execFile?: Function, powershellPath?: string }} [deps]
 */
export async function listIdmTasks(deps = {}) {
  const raw = await queryTasks(deps);
  const items = Array.isArray(raw) ? raw : raw === undefined || raw === null ? [] : [raw];
  return items
    .map(normalizeTask)
    .filter((task) => Number.isFinite(task.id))
    .sort((a, b) => b.id - a.id)
    .map((task) => verifyTaskFile(task, deps));
}

/**
 * Read one IDM task by numeric id.
 * @param {unknown} id
 * @param {{ platform?: NodeJS.Platform, execFile?: Function, powershellPath?: string }} [deps]
 */
export async function getIdmTask(id, deps = {}) {
  const taskId = parseTaskId(id);
  const raw = await queryTasks(deps, taskId);
  if (raw === null || raw === undefined || raw?.error === 'not_found') {
    throw new IdmError(`IDM task #${taskId} was not found in IDM's download list.`, 'IDM_TASK_NOT_FOUND');
  }
  return verifyTaskFile(normalizeTask(raw), deps);
}

/**
 * Validate a task id given as a number or numeric string.
 * @param {unknown} input
 */
export function parseTaskId(input) {
  const value = typeof input === 'number' ? input : typeof input === 'string' ? Number(input.trim()) : NaN;
  if (!Number.isInteger(value) || value < 1) {
    throw new IdmError('id must be a positive integer task id from idm_download or idm_list.', 'IDM_TASK_ID_INVALID');
  }
  return value;
}

/**
 * Numeric task ids currently stored by IDM (fast subkey listing only).
 * Returns null when the registry cannot be read, so callers can tell a failed
 * read apart from an empty download list.
 */
export async function listTaskIds(deps = {}) {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'win32') return null;
  const exec = deps.execFile ?? execFileAsync;
  try {
    const { stdout } = await exec('reg.exe', ['query', REG_ROOT], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
      maxBuffer: 1024 * 1024,
    });
    const ids = [];
    for (const raw of String(stdout).split(/\r?\n/)) {
      const match = /^HKEY_CURRENT_USER\\Software\\DownloadManager\\([^\\]+)$/.exec(raw.trim());
      if (match && /^\d+$/.test(match[1])) ids.push(Number(match[1]));
    }
    return ids;
  } catch {
    return null;
  }
}

function comparableUrl(value) {
  try {
    const parsed = new URL(value);
    parsed.hash = '';
    return parsed.href;
  } catch {
    return String(value ?? '').trim();
  }
}

/**
 * Wait for IDM to create the registry entry for a download that was just launched.
 * Only a task whose URL matches the requested URL is accepted; after the timeout
 * this returns null instead of guessing.
 * @param {number[]} beforeIds task ids present before launching
 * @param {{ url?: string, timeoutMs?: number, intervalMs?: number } & Record<string, any>} [options]
 * @returns {Promise<number | null>}
 */
export async function waitForNewTaskId(beforeIds, options = {}) {
  const { url, timeoutMs = 5000, intervalMs = 150, ...deps } = options;
  const known = new Set(beforeIds);
  const deadline = Date.now() + timeoutMs;
  const wantedUrl = url === undefined ? undefined : comparableUrl(url);
  while (Date.now() < deadline) {
    const current = await listTaskIds(deps);
    if (!Array.isArray(current)) {
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
      continue;
    }
    const fresh = current.filter((id) => !known.has(id)).sort((a, b) => b - a);
    for (const id of fresh) {
      if (wantedUrl === undefined) return id;
      try {
        const task = await getIdmTask(id, deps);
        if (task.url !== null && comparableUrl(task.url) === wantedUrl) return id;
      } catch {
        // The entry may still be incomplete; try again on the next poll.
      }
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return null;
}
