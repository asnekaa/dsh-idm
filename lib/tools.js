import { win32 as path } from 'node:path';
import {
  detectIdm,
  isIdmRunning,
  normalizeConfig,
  redactUrl,
  sendToIdm,
} from './idm.js';

export const DOWNLOAD_TOOL_NAME = 'idm_download';
export const STATUS_TOOL_NAME = 'idm_status';

function guidanceText(options) {
  return [
    'Saving a file from a URL on this Windows PC: use idm_download instead of curl, wget, PowerShell, or browser-style downloads when the user asks you to download a file or when you need to save a remote file to disk. It hands the link to Internet Download Manager (IDM), which shows its own progress window, and returns before the transfer finishes.',
    ...(options.guardShellDownloads
      ? ['While IDM is available, shell commands that save a download to disk (curl -o/-O, wget, output redirection, PowerShell -OutFile/-Destination) are refused before running; do not retry them, call idm_download instead. When IDM is unavailable, or the command needs custom headers/cookies/POST options, shell downloads are allowed.']
      : []),
    'Keep using web_fetch to read web content. Do not route package installs or other tool-managed fetches through idm_download unless the user wants the file saved to disk.',
    'If idm_download says IDM is unavailable or fails, tell the user instead of silently switching downloaders; fall back only if the user wants another method.',
    'Before saying a download finished, verify the file on disk: idm_download only confirms that IDM accepted the launch request.',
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
    lines.push('Install Internet Download Manager, or set idmPath in the dsh-idm plugin configuration.');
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
      'Optionally choose the destination directory and file name. Call idm_status if IDM is not found or the user asks whether IDM is available.',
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
          description: 'Destination directory. Absolute paths are used as-is; relative paths resolve inside the default download directory (usually %USERPROFILE%\\Downloads). The directory is created when missing. Omit to use the default directory.',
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
      const detection = detectIdm(options);
      const running = detection.found ? await isIdmRunning() : null;
      return formatIdmStatus(detection, running);
    },
    presentCall() {
      return { card: 'generic', title: 'Check Internet Download Manager', kind: 'read' };
    },
  };
}
