import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { win32 as path } from 'node:path';
import { promisify } from 'node:util';
import { IdmError } from './errors.js';
import { listTaskIds, waitForNewTaskId } from './tasks.js';

/** Registry key IDM uses for its installation and version information. */
export const IDM_REGISTRY_KEY = 'HKCU\\Software\\DownloadManager';

const execFileAsync = promisify(execFile);
const ALLOWED_PROTOCOLS = new Set(['http:', 'https:', 'ftp:']);
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])([ .].*)?$/i;

/**
 * Read a string config field. Empty and missing values mean "use the default".
 * @param {unknown} value
 * @param {string} field
 */
function optionalConfigString(value, field) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') {
    throw new IdmError(`dsh-idm config field "${field}" must be a string.`, 'IDM_CONFIG_INVALID');
  }
  return value.trim();
}

/**
 * Validate and normalize the part of the plugin config this package reads.
 * @param {unknown} config
 */
export function normalizeConfig(config) {
  if (config === undefined || config === null) {
    return { idmPath: '', defaultDirectory: '', guardShellDownloads: true };
  }
  if (typeof config !== 'object' || Array.isArray(config)) {
    throw new IdmError('dsh-idm config must be an object.', 'IDM_CONFIG_INVALID');
  }
  const guard = config.guardShellDownloads;
  if (guard !== undefined && guard !== null && typeof guard !== 'boolean') {
    throw new IdmError('dsh-idm config field "guardShellDownloads" must be a boolean.', 'IDM_CONFIG_INVALID');
  }
  return {
    idmPath: optionalConfigString(config.idmPath, 'idmPath'),
    defaultDirectory: optionalConfigString(config.defaultDirectory, 'defaultDirectory'),
    guardShellDownloads: guard ?? true,
  };
}

/**
 * Case-insensitive environment lookup; Windows environment names are case-insensitive.
 * @param {NodeJS.ProcessEnv} env
 * @param {string} name
 */
function envValue(env, name) {
  const wanted = name.toLowerCase();
  const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === wanted);
  const value = key === undefined ? undefined : env[key];
  return typeof value === 'string' ? value : undefined;
}

/** @param {NodeJS.ProcessEnv} env */
function homeDirectory(env) {
  return envValue(env, 'USERPROFILE')?.trim() || envValue(env, 'HOME')?.trim() || homedir();
}

/**
 * Expand %VARIABLE% references and a leading ~ in a Windows path.
 * @param {string} input
 * @param {NodeJS.ProcessEnv} env
 */
export function expandPath(input, env = process.env) {
  let value = String(input).trim();
  value = value.replace(/%([^%]+)%/g, (match, name) => envValue(env, name) ?? match);
  if (value === '~') return homeDirectory(env);
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return path.join(homeDirectory(env), value.slice(2));
  }
  return value;
}

/**
 * Parse one `reg query` value line such as `ExePath    REG_SZ    D:\...\IDMan.exe`.
 * @param {string} output
 * @param {string} valueName
 */
export function parseRegistryValue(output, valueName) {
  const wanted = valueName.toLowerCase();
  for (const rawLine of String(output).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^(\S+)\s+(REG_[A-Z0-9_]+)\s+(.*)$/i.exec(line);
    if (match && match[1].toLowerCase() === wanted) {
      const value = match[3].trim();
      return value.length > 0 ? value : undefined;
    }
  }
  return undefined;
}

/**
 * Read one string value from IDM's registry key. Returns undefined on any failure.
 * @param {string} valueName
 */
export function readRegistryValue(valueName) {
  if (process.platform !== 'win32') return undefined;
  try {
    const output = execFileSync('reg.exe', ['query', IDM_REGISTRY_KEY, '/v', valueName], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return parseRegistryValue(output, valueName);
  } catch {
    return undefined;
  }
}

/**
 * Async counterpart of {@link readRegistryValue} so callers do not block the event loop.
 * @param {string} valueName
 */
export async function readRegistryValueAsync(valueName) {
  if (process.platform !== 'win32') return undefined;
  try {
    const { stdout } = await execFileAsync('reg.exe', ['query', IDM_REGISTRY_KEY, '/v', valueName], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
      maxBuffer: 1024 * 1024,
    });
    return parseRegistryValue(stdout, valueName);
  } catch {
    return undefined;
  }
}

/**
 * Standard IDM install locations, in addition to the registry value.
 * @param {NodeJS.ProcessEnv} env
 */
export function commonIdmPaths(env = process.env) {
  const programFiles = envValue(env, 'ProgramFiles') || 'C:\\Program Files';
  const programFilesX86 = envValue(env, 'ProgramFiles(x86)') || 'C:\\Program Files (x86)';
  const localAppData = envValue(env, 'LOCALAPPDATA');
  const roots = [programFilesX86, programFiles];
  if (localAppData) roots.push(path.join(localAppData, 'Programs'), localAppData);
  return roots.map((root) => path.join(root, 'Internet Download Manager', 'IDMan.exe'));
}

/**
 * Find IDMan.exe. Precedence: config.idmPath, IDM_PATH, IDM's registry value, common folders.
 * A configured idmPath is strict: if it does not exist, auto-detection is not used.
 * @param {unknown} rawConfig
 * @param {{
 *   env?: NodeJS.ProcessEnv,
 *   existsSync?: (path: string) => boolean,
 *   readRegistryValue?: (name: string) => string | undefined,
 * }} [deps]
 */
export function detectIdm(rawConfig = {}, deps = {}) {
  const config = normalizeConfig(rawConfig);
  const env = deps.env ?? process.env;
  const exists = deps.existsSync ?? existsSync;
  const readRegistry = deps.readRegistryValue ?? readRegistryValue;
  const readVersion = () => {
    try {
      return readRegistry('idmvers') || undefined;
    } catch {
      return undefined;
    }
  };
  const checked = [];

  if (config.idmPath) {
    const configuredPath = path.normalize(expandPath(config.idmPath, env));
    checked.push({ source: 'config', path: configuredPath });
    if (exists(configuredPath)) {
      return { found: true, exePath: configuredPath, source: 'config', version: readVersion(), checked };
    }
    return {
      found: false,
      reason: `The configured idmPath does not exist: ${configuredPath}`,
      checked,
    };
  }

  const candidates = [];
  const envPath = envValue(env, 'IDM_PATH')?.trim();
  if (envPath) candidates.push({ source: 'IDM_PATH', path: expandPath(envPath, env) });
  try {
    const registryPath = readRegistry('ExePath')?.trim();
    if (registryPath) candidates.push({ source: 'registry', path: expandPath(registryPath, env) });
  } catch {
    // A broken registry read only removes one detection source; common folders are still checked.
  }
  for (const candidate of commonIdmPaths(env)) {
    candidates.push({ source: 'common location', path: candidate });
  }

  for (const candidate of candidates) {
    const exePath = path.normalize(candidate.path);
    checked.push({ source: candidate.source, path: exePath });
    if (exists(exePath)) {
      return { found: true, exePath, source: candidate.source, version: readVersion(), checked };
    }
  }
  return {
    found: false,
    reason: 'Internet Download Manager (IDM) was not found.',
    checked,
  };
}

/**
 * Async version of {@link detectIdm} for tool, guard, and download paths.
 * @param {unknown} [rawConfig]
 * @param {{
 *   env?: NodeJS.ProcessEnv,
 *   existsSync?: (path: string) => boolean,
 *   readRegistryValue?: (name: string) => string | undefined | Promise<string | undefined>,
 * }} [deps]
 */
export async function detectIdmAsync(rawConfig = {}, deps = {}) {
  const config = normalizeConfig(rawConfig);
  const env = deps.env ?? process.env;
  const exists = deps.existsSync ?? existsSync;
  const readRegistry = deps.readRegistryValue ?? readRegistryValueAsync;
  const readVersion = async () => {
    try {
      return (await readRegistry('idmvers')) || undefined;
    } catch {
      return undefined;
    }
  };
  const checked = [];

  if (config.idmPath) {
    const configuredPath = path.normalize(expandPath(config.idmPath, env));
    checked.push({ source: 'config', path: configuredPath });
    if (exists(configuredPath)) {
      return { found: true, exePath: configuredPath, source: 'config', version: await readVersion(), checked };
    }
    return {
      found: false,
      reason: `The configured idmPath does not exist: ${configuredPath}`,
      checked,
    };
  }

  const candidates = [];
  const envPath = envValue(env, 'IDM_PATH')?.trim();
  if (envPath) candidates.push({ source: 'IDM_PATH', path: expandPath(envPath, env) });
  try {
    const registryPath = (await readRegistry('ExePath'))?.trim();
    if (registryPath) candidates.push({ source: 'registry', path: expandPath(registryPath, env) });
  } catch {
    // A broken registry read only removes one detection source; common folders are still checked.
  }
  for (const candidate of commonIdmPaths(env)) {
    candidates.push({ source: 'common location', path: candidate });
  }

  for (const candidate of candidates) {
    const exePath = path.normalize(candidate.path);
    checked.push({ source: candidate.source, path: exePath });
    if (exists(exePath)) {
      return { found: true, exePath, source: candidate.source, version: await readVersion(), checked };
    }
  }
  return {
    found: false,
    reason: 'Internet Download Manager (IDM) was not found.',
    checked,
  };
}

/**
 * Validate a download URL and return both the value passed to IDM and a credential-free display form.
 * @param {unknown} input
 */
export function validateDownloadUrl(input) {
  if (typeof input !== 'string' || input.trim().length === 0) {
    throw new IdmError('A non-empty download URL is required.', 'IDM_URL_INVALID');
  }
  const url = input.trim();
  if (/[\u0000-\u001f\u007f]/.test(url)) {
    throw new IdmError('The download URL must not contain control characters or line breaks.', 'IDM_URL_INVALID');
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new IdmError(`Not a valid URL: ${redactUrl(url)}`, 'IDM_URL_INVALID');
  }
  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    throw new IdmError(
      `Unsupported URL scheme "${parsed.protocol}". dsh-idm accepts http, https, and ftp links.`,
      'IDM_URL_UNSUPPORTED',
    );
  }
  return { url, displayUrl: redactUrl(url) };
}

/**
 * Remove embedded credentials before a URL is shown in a tool result or UI title.
 * @param {string} input
 */
export function redactUrl(input) {
  const text = String(input ?? '').trim();
  try {
    const url = new URL(text);
    if (!url.username && !url.password) return text;
    url.username = '';
    url.password = '';
    return url.toString();
  } catch {
    return text;
  }
}

/**
 * Validate the optional `filename` argument. IDM receives /f only when this is set.
 * @param {unknown} input
 */
export function validateFilename(input) {
  if (input === undefined || input === null) return undefined;
  if (typeof input !== 'string') {
    throw new IdmError('filename must be a string.', 'IDM_FILENAME_INVALID');
  }
  const filename = input.trim();
  if (!filename) {
    throw new IdmError('filename must not be empty; omit it to let IDM choose a name.', 'IDM_FILENAME_INVALID');
  }
  if (/[<>:"/\\|?*\u0000-\u001f]/.test(filename)) {
    throw new IdmError(
      `filename must be a plain file name without path separators or any of <>:"/\\|?*: ${filename}`,
      'IDM_FILENAME_INVALID',
    );
  }
  if (/[. ]$/.test(filename)) {
    throw new IdmError('filename must not end with a dot or a space.', 'IDM_FILENAME_INVALID');
  }
  if (WINDOWS_RESERVED_NAME.test(filename)) {
    throw new IdmError(`filename uses a reserved Windows device name: ${filename}`, 'IDM_FILENAME_INVALID');
  }
  return filename;
}

/**
 * Resolve the destination directory. Relative paths are resolved inside the default directory,
 * which is config.defaultDirectory or %USERPROFILE%\Downloads. The directory is not created here.
 * @param {unknown} inputPath
 * @param {unknown} rawConfig
 * @param {NodeJS.ProcessEnv} [env]
 */
export function resolveDownloadDirectory(inputPath, rawConfig = {}, env = process.env) {
  const config = normalizeConfig(rawConfig);
  const fallbackRoot = config.defaultDirectory
    ? expandPath(config.defaultDirectory, env)
    : path.join(homeDirectory(env), 'Downloads');
  const defaultDirectory = path.normalize(
    path.isAbsolute(fallbackRoot) ? fallbackRoot : path.resolve(homeDirectory(env), fallbackRoot),
  );
  if (inputPath === undefined || inputPath === null) return defaultDirectory;
  if (typeof inputPath !== 'string') {
    throw new IdmError('path must be a string.', 'IDM_PATH_INVALID');
  }
  const wanted = inputPath.trim();
  if (!wanted) return defaultDirectory;
  const expanded = expandPath(wanted, env);
  if (path.isAbsolute(expanded)) return path.normalize(expanded);
  const resolved = path.normalize(path.resolve(defaultDirectory, expanded));
  const relative = path.relative(defaultDirectory, resolved);
  if (relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))) {
    return resolved;
  }
  throw new IdmError(
    `A relative path must stay inside the default download directory (${defaultDirectory}): ${wanted}`,
    'IDM_PATH_INVALID',
  );
}

/**
 * Build the IDMan.exe arguments. `/n` suppresses IDM's questions; `/a` only queues the link.
 * @param {{ url: string, directory: string, filename?: string, start?: boolean }} request
 */
export function buildIdmArgs(request) {
  const args = ['/d', request.url, '/p', request.directory];
  if (request.filename) args.push('/f', request.filename);
  args.push('/n');
  if (request.start === false) args.push('/a');
  return args;
}

/**
 * Start IDMan.exe without a shell and resolve once the process has spawned.
 * @param {string} exePath
 * @param {string[]} args
 * @param {{ spawn?: typeof spawn, timeoutMs?: number }} [deps]
 */
export function launchIdm(exePath, args, deps = {}) {
  const spawnImpl = deps.spawn ?? spawn;
  const timeoutMs = deps.timeoutMs ?? 10000;
  return new Promise((resolvePromise, reject) => {
    let child;
    try {
      child = spawnImpl(exePath, args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
    } catch (error) {
      reject(new IdmError(
        `Could not start Internet Download Manager at ${exePath}: ${error.message}`,
        'IDM_LAUNCH_FAILED',
        { cause: error },
      ));
      return;
    }

    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch {
        // The child may already have exited; the timeout error is the useful outcome.
      }
      try {
        child.unref();
      } catch {
        // The handle may already be gone after kill.
      }
      reject(new IdmError(
        `Timed out while starting Internet Download Manager at ${exePath}.`,
        'IDM_LAUNCH_FAILED',
      ));
    }, timeoutMs);

    child.once('spawn', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.unref();
      } catch {
        // A detached GUI process has no result to collect.
      }
      resolvePromise({ pid: typeof child.pid === 'number' ? child.pid : null });
    });
    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.unref();
      } catch {
        // Ignore cleanup failures; report the spawn failure.
      }
      reject(new IdmError(
        `Could not start Internet Download Manager at ${exePath}: ${error.message}`,
        'IDM_LAUNCH_FAILED',
        { cause: error },
      ));
    });
  });
}

/**
 * Check whether IDMan.exe currently appears in the Windows process list.
 * @returns {Promise<boolean | null>} Whether IDMan.exe is running, or null when tasklist could not be read.
 * @param {{ execFile?: typeof execFile }} [deps]
 */
export async function isIdmRunning(deps = {}) {
  const exec = deps.execFile ?? execFileAsync;
  try {
    const { stdout } = await exec(
      'tasklist.exe',
      ['/FI', 'IMAGENAME eq IDMan.exe', '/NH', '/FO', 'CSV'],
      { encoding: 'utf8', windowsHide: true, timeout: 5000 },
    );
    return /IDMan\.exe/i.test(stdout);
  } catch {
    return null;
  }
}

/**
 * Validate, detect IDM, create the destination directory, and hand one URL to IDM.
 * @param {{ url: string, path?: string, filename?: string, start?: boolean }} request
 * @param {unknown} [rawConfig]
 * @param {{
 *   platform?: NodeJS.Platform,
 *   env?: NodeJS.ProcessEnv,
 *   existsSync?: (path: string) => boolean,
 *   readRegistryValue?: (name: string) => string | undefined,
 *   mkdirSync?: typeof mkdirSync,
 *   spawn?: typeof spawn,
 *   timeoutMs?: number,
 * }} [deps]
 */
export async function sendToIdm(request, rawConfig = {}, deps = {}) {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'win32') {
    throw new IdmError(
      'Internet Download Manager downloads are supported only on Windows.',
      'IDM_UNSUPPORTED_PLATFORM',
    );
  }
  if (request === null || typeof request !== 'object') {
    throw new IdmError('Download request must be an object.', 'IDM_REQUEST_INVALID');
  }
  if (request.start !== undefined && typeof request.start !== 'boolean') {
    throw new IdmError('start must be true or false.', 'IDM_REQUEST_INVALID');
  }

  const config = normalizeConfig(rawConfig);
  const { url, displayUrl } = validateDownloadUrl(request.url);
  const filename = validateFilename(request.filename);
  const env = deps.env ?? process.env;
  const detection = await detectIdmAsync(config, deps);
  if (!detection.found) {
    throw new IdmError(
      `${detection.reason} Install Internet Download Manager and make sure its ExePath registry value exists.`,
      'IDM_NOT_FOUND',
    );
  }

  const directory = resolveDownloadDirectory(request.path, config, env);
  const mkdir = deps.mkdirSync ?? mkdirSync;
  try {
    mkdir(directory, { recursive: true });
  } catch (error) {
    throw new IdmError(
      `Could not create download directory ${directory}: ${error.message}`,
      'IDM_DIRECTORY_FAILED',
      { cause: error },
    );
  }

  const start = request.start !== false;
  const args = buildIdmArgs({ url, directory, filename, start });
  let beforeIds = null;
  if (typeof deps.resolveTaskId !== 'function') {
    try {
      beforeIds = await listTaskIds({ platform, execFile: deps.execFile });
    } catch {
      beforeIds = null;
    }
  }
  const launched = await launchIdm(detection.exePath, args, deps);
  let id = null;
  try {
    if (typeof deps.resolveTaskId === 'function') {
      id = await deps.resolveTaskId(url);
    } else if (Array.isArray(beforeIds)) {
      id = await waitForNewTaskId(beforeIds, {
        url,
        platform,
        execFile: deps.execFile,
        timeoutMs: deps.taskLookupTimeoutMs ?? 5000,
      });
    }
  } catch {
    // The launch already succeeded; a missing task id only means progress cannot be queried by id yet.
    id = null;
  }
  return {
    status: start ? 'started' : 'queued',
    id: typeof id === 'number' && Number.isInteger(id) ? id : null,
    url: displayUrl,
    directory,
    filename: filename ?? null,
    idmPath: detection.exePath,
    source: detection.source,
    version: detection.version ?? null,
    pid: launched.pid,
  };
}
