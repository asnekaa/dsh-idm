import { win32 as path } from 'node:path';
import { IdmError } from './errors.js';
import {
  detectIdmAsync,
  isIdmRunning,
  normalizeConfig,
  redactUrl,
  sendToIdm,
} from './idm.js';
import { getIdmTask, listIdmTasks } from './tasks.js';

export const DOWNLOAD_TOOL_NAME = 'idm_download';
export const STATUS_TOOL_NAME = 'idm_status';
export const LIST_TOOL_NAME = 'idm_list';
export const PROGRESS_TOOL_NAME = 'idm_progress';

export const TASK_STATUSES = Object.freeze(['downloading', 'queued', 'completed', 'stopped', 'failed']);

function guidanceText(options) {
  return [
    'Saving a file from a URL on this Windows PC: use idm_download instead of curl, wget, PowerShell, or browser-style downloads when the user asks you to download a file or when you need to save a remote file to disk. It hands the link to Internet Download Manager (IDM), which shows its own progress window, and returns before the transfer finishes.',
    'Use idm_list to see IDM download tasks and their statuses (downloading, queued, completed, stopped, failed). Use idm_progress with a task id from idm_download or idm_list to check progress, speed, downloaded/total size, and remaining time.',
    ...(options.guardShellDownloads
      ? ['While IDM is available, shell commands that save a download to disk (curl -o/-O, wget, output redirection, PowerShell -OutFile/-Destination) are refused before running; do not retry them, call idm_download instead. When IDM is unavailable, or the command needs custom headers/cookies/POST options, shell downloads are allowed.']
      : []),
    'Keep using web_fetch to read web content. Do not route package installs or other tool-managed fetches through idm_download unless the user wants the file saved to disk.',
    'If idm_download says IDM is unavailable or fails, tell the user instead of silently switching downloaders; fall back only if the user wants another method.',
    'Before saying a download finished, verify the file on disk or check idm_progress: idm_download only confirms that IDM accepted the launch request. IDM writes progress to the registry periodically, so values may lag slightly.',
  ].join('\n');
}

const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: String(value) }],
};

function clipped(value, maxLength) {
  const text = String(value ?? '');
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

/** Human-readable byte size. */
export function formatBytes(value) {
  if (!Number.isFinite(value) || value < 0) return 'unknown';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let number = value;
  let unit = 0;
  while (number >= 1024 && unit < units.length - 1) {
    number /= 1024;
    unit += 1;
  }
  const digits = unit === 0 ? 0 : number >= 100 ? 0 : number >= 10 ? 1 : 2;
  return `${number.toFixed(digits)} ${units[unit]}`;
}

/** Human-readable duration from seconds. */
export function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return 'unknown';
  const total = Math.ceil(seconds);
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes}m ${total % 60}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

const STATUS_LABELS = Object.freeze({
  downloading: 'downloading',
  queued: 'queued',
  completed: 'completed',
  stopped: 'stopped',
  failed: 'failed',
  unknown: 'unknown',
});

function statusLabel(status) {
  return STATUS_LABELS[status] ?? 'unknown';
}

/**
 * One-line summary of a task for idm_list.
 * @param {ReturnType<typeof import('./tasks.js').normalizeTask>} task
 */
export function formatTaskLine(task) {
  const parts = [`#${task.id}`, statusLabel(task.status)];
  if (task.fileName) parts.push(task.fileName);
  const metrics = [];
  if (task.totalSize > 0) {
    metrics.push(`${task.progressPercent ?? 0}% (${formatBytes(task.downloaded)} / ${formatBytes(task.totalSize)})`);
  } else if (task.downloaded > 0) {
    metrics.push(`${formatBytes(task.downloaded)} downloaded, total size unknown`);
  }
  if (task.speed !== null) metrics.push(`${formatBytes(task.speed)}/s`);
  if (task.remainingSeconds !== null) metrics.push(`ETA ${formatDuration(task.remainingSeconds)}`);
  if (metrics.length > 0) parts.push(metrics.join('  '));
  if ((task.status === 'failed' || task.status === 'stopped') && task.lastResult) {
    parts.push(`${task.status === 'failed' ? 'error' : 'reason'}: ${clipped(task.lastResult, 100)}`);
  }
  if (task.status === 'completed' && task.verified === false) {
    parts.push(task.fileExists ? '[file size mismatch]' : '[file missing on disk]');
  }
  if (task.savePath) parts.push(`-> ${task.savePath}`);
  return parts.join('  ');
}

/**
 * Render the idm_list output.
 * @param {Awaited<ReturnType<typeof listIdmTasks>>} tasks
 * @param {{ total: number, totalAll: number, status: string }} meta
 */
export function formatTaskList(tasks, meta) {
  if (meta.totalAll === 0) return 'No IDM download tasks found.';
  if (meta.total === 0) {
    return `No IDM download tasks with status "${meta.status}". ${meta.totalAll} task(s) total; call idm_list without a status filter to see them.`;
  }
  const lines = [];
  const filter = meta.status === 'all' ? '' : `, status ${meta.status}`;
  lines.push(`IDM download tasks: showing ${tasks.length} of ${meta.total}${meta.total !== meta.totalAll ? ` (of ${meta.totalAll} total${filter})` : ''}, newest first:`);
  for (const task of tasks) lines.push(`- ${formatTaskLine(task)}`);
  if (meta.total > tasks.length) {
    lines.push(`(${meta.total - tasks.length} more not shown; raise limit or filter by status.)`);
  }
  return lines.join('\n');
}

/**
 * Render the idm_progress output.
 * @param {ReturnType<typeof import('./tasks.js').normalizeTask>} task
 */
export function formatTaskProgress(task) {
  const lines = [
    `Task #${task.id}`,
    `Status: ${statusLabel(task.status)}`,
  ];
  if (task.fileName) lines.push(`File: ${task.fileName}`);
  if (task.url) lines.push(`URL: ${redactUrl(task.url)}`);
  if (task.savePath) lines.push(`Save to: ${task.savePath}`);
  if (task.totalSize > 0) {
    lines.push(`Downloaded: ${formatBytes(task.downloaded)} / ${formatBytes(task.totalSize)} (${task.progressPercent ?? 0}%)`);
  } else if (task.downloaded > 0) {
    lines.push(`Downloaded: ${formatBytes(task.downloaded)} (total size unknown)`);
  } else {
    lines.push('Downloaded: 0 B (total size unknown)');
  }
  if (task.speed !== null) lines.push(`Speed: ${formatBytes(task.speed)}/s`);
  if (task.remainingSeconds !== null) lines.push(`Remaining: ${formatDuration(task.remainingSeconds)}`);
  if (task.verified === true) {
    lines.push(`File check: present${task.fileSizeOnDisk !== null ? ` (${formatBytes(task.fileSizeOnDisk)})` : ''}, size matches`);
  } else if (task.verified === false) {
    if (task.fileExists && task.fileSizeOnDisk !== null) {
      lines.push(`File check: size mismatch (on disk ${formatBytes(task.fileSizeOnDisk)}, expected ${task.totalSize > 0 ? formatBytes(task.totalSize) : 'unknown'})`);
    } else {
      lines.push('File check: file not found on disk');
    }
  }
  if (task.dateAdded) lines.push(`Added: ${task.dateAdded}`);
  if (task.lastResult) lines.push(`Last message: ${task.lastResult}`);
  return lines.join('\n');
}

/**
 * Render the result of sendToIdm as a concise tool result for the model.
 * @param {Awaited<ReturnType<typeof sendToIdm>>} result
 */
export function formatSendResult(result) {
  const target = result.filename
    ? path.join(result.directory, result.filename)
    : `${result.directory} (file name chosen by IDM)`;
  const heading = result.status === 'queued'
    ? 'Added to the IDM download queue without starting it.'
    : 'Handed the download to Internet Download Manager (IDM).';
  return [
    heading,
    ...(result.id ? [`Task ID: ${result.id} (track it with idm_progress)`] : ['Task ID: not available yet (call idm_list to find it)']),
    `URL: ${result.url}`,
    `Save to: ${target}`,
    `IDM: ${result.idmPath}${result.version ? ` (${result.version})` : ''}`,
    'IDM manages the transfer in its own window; this tool does not wait for the download to finish.',
  ].join('\n');
}

/**
 * Render the status tool output.
 * @param {ReturnType<typeof detectIdm>} detection
 * @param {boolean | null} running
 */
export function formatIdmStatus(detection, running) {
  if (!detection.found) {
    const lines = [`IDM installed: no`, `Reason: ${detection.reason}`];
    if (detection.checked?.length) {
      lines.push('Checked:');
      for (const entry of detection.checked) lines.push(`- ${entry.source}: ${entry.path}`);
    }
    lines.push('Install Internet Download Manager and make sure its ExePath registry value exists.');
    return lines.join('\n');
  }
  return [
    'IDM installed: yes',
    `Version: ${detection.version ?? 'unknown'}`,
    `Path: ${detection.exePath}`,
    `Detected via: ${detection.source}`,
    `Running: ${running === null ? 'unknown' : running ? 'yes' : 'no'}`,
  ].join('\n');
}

/**
 * Create the idm_download tool definition. It is a plain ToolDefinition so the bundle
 * does not need to import any DSH package at runtime.
 * @param {unknown} [config]
 */
export function createIdmDownloadTool(config = {}) {
  const options = normalizeConfig(config);
  return {
    name: DOWNLOAD_TOOL_NAME,
    description: [
      'Download a file with Internet Download Manager (IDM) installed on this Windows PC.',
      'Use this instead of curl, wget, PowerShell, or browser downloads when you need to save a file from a URL to disk.',
      'IDM shows its own progress window and manages the transfer; this tool returns after handing the request to IDM, not when the download finishes.',
      'Optionally choose the destination directory and file name. Call idm_status if IDM is not found, idm_list to see tasks and their statuses, and idm_progress to check one task.',
    ].join(' '),
    guidance: {
      order: 'TOOLS_SDK',
      text: guidanceText(options),
    },
    parameters: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'The http, https, or ftp URL to download.',
        },
        path: {
          type: 'string',
          description: 'Destination directory. Absolute paths are used as-is; relative paths resolve inside the default download directory (usually %USERPROFILE%\\Downloads) and must not escape it with "..". The directory is created when missing. Omit to use the default directory.',
        },
        filename: {
          type: 'string',
          description: 'Plain file name to save as, without folders. Omit to let IDM choose the name from the URL or server response.',
        },
        start: {
          type: 'boolean',
          description: 'true (default) starts the download immediately. false adds it to IDM\'s queue without starting it.',
        },
      },
      required: ['url'],
      additionalProperties: false,
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      exec?.signal?.throwIfAborted?.();
      const result = await sendToIdm({
        url: args?.url,
        path: args?.path,
        filename: args?.filename,
        start: args?.start,
      }, options);
      return formatSendResult(result);
    },
    presentCall(args) {
      const url = typeof args?.url === 'string' && args.url.trim() ? redactUrl(args.url) : 'download';
      const rawInput = args !== null && typeof args === 'object' && !Array.isArray(args) && typeof args.url === 'string'
        ? { ...args, url: redactUrl(args.url) }
        : args;
      return {
        card: 'generic',
        title: `Download with IDM: ${clipped(url, 90)}`,
        kind: 'execute',
        rawInput,
      };
    },
  };
}

/**
 * Create the idm_list tool definition.
 */
export function createIdmListTool(deps = {}) {
  return {
    name: LIST_TOOL_NAME,
    description: [
      'List Internet Download Manager (IDM) download tasks on this Windows PC, newest first.',
      'Each task shows its id, status (downloading, queued, completed, stopped = paused or cancelled, failed = error), file name, progress, speed, and save path.',
      'Completed tasks are checked on disk for existence and size; a missing file or size mismatch is reported.',
      'Optionally filter by status and limit how many tasks are returned. Progress values come from IDM\'s registry and may lag a second or two.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['all', ...TASK_STATUSES],
          description: 'Only show tasks with this status: downloading, queued, completed, stopped (paused or cancelled), failed (error), or all. Defaults to "all".',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description: 'Maximum number of tasks to show, newest first. Defaults to 20.',
        },
      },
      additionalProperties: false,
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      exec?.signal?.throwIfAborted?.();
      const status = args?.status ?? 'all';
      if (status !== 'all' && !TASK_STATUSES.includes(status)) {
        throw new IdmError(`status must be one of: all, ${TASK_STATUSES.join(', ')}.`, 'IDM_REQUEST_INVALID');
      }
      const limit = Number.isInteger(args?.limit) ? args.limit : 20;
      if (limit < 1 || limit > 100) {
        throw new IdmError('limit must be an integer from 1 to 100.', 'IDM_REQUEST_INVALID');
      }
      const all = await listIdmTasks(deps);
      const filtered = status === 'all' ? all : all.filter((task) => task.status === status);
      const shown = filtered.slice(0, limit);
      return formatTaskList(shown, { total: filtered.length, totalAll: all.length, status });
    },
    presentCall(args) {
      const status = args?.status && args.status !== 'all' ? ` (${args.status})` : '';
      return { card: 'generic', title: `List IDM download tasks${status}`, kind: 'read' };
    },
  };
}

/**
 * Create the idm_progress tool definition.
 */
export function createIdmProgressTool(deps = {}) {
  return {
    name: PROGRESS_TOOL_NAME,
    description: [
      'Get the status and progress of one Internet Download Manager (IDM) download task on this Windows PC.',
      'Reports task status (downloading, queued, completed, stopped = paused or cancelled, failed = error), downloaded and total size, percent, current speed, remaining time, save path, URL, and the last error message.',
      'For completed tasks it verifies that the file exists on disk and matches the expected size.',
      'Pass the numeric task id returned by idm_download or shown by idm_list. Progress values come from IDM\'s registry and may lag a second or two.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: 'Numeric task id shown by idm_download or idm_list, for example "229".',
        },
      },
      required: ['id'],
      additionalProperties: false,
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      exec?.signal?.throwIfAborted?.();
      const task = await getIdmTask(args?.id, deps);
      return formatTaskProgress(task);
    },
    presentCall(args) {
      const id = args?.id === undefined || args?.id === null ? '' : ` #${args.id}`;
      return { card: 'generic', title: `Check IDM download task${id}`, kind: 'read' };
    },
  };
}

/**
 * Create the idm_status tool definition.
 * @param {unknown} [config]
 */
export function createIdmStatusTool(config = {}) {
  const options = normalizeConfig(config);
  return {
    name: STATUS_TOOL_NAME,
    description: [
      'Check whether Internet Download Manager (IDM) is installed or running on this Windows PC.',
      'Reports the IDMan.exe path that dsh-idm will use, how it was found, the installed version, and whether IDM is running.',
      'Use this to diagnose idm_download failures or to confirm availability. It does not add or change downloads.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    output: TEXT_OUTPUT,
    async execute(_args, exec) {
      exec?.signal?.throwIfAborted?.();
      const detection = await detectIdmAsync(options);
      const running = detection.found ? await isIdmRunning() : null;
      return formatIdmStatus(detection, running);
    },
    presentCall() {
      return { card: 'generic', title: 'Check Internet Download Manager', kind: 'read' };
    },
  };
}
