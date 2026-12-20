/**
 * Shell download guard: while IDM is available, refuse shell commands that save
 * an HTTP(S)/FTP download to disk and point the model at idm_download instead.
 * Ambiguous commands and requests needing headers/cookies/POST are allowed.
 * A workflow preference, not a security boundary.
 */
import { detectIdm } from './idm.js';

const URL_TOKEN = /^(?:https?|ftp):\/\/\S+$/i;
const NULL_SINK = /^(?:-|\/dev\/null|nul|\$null)$/i;
const BACKSLASH_SPECIAL = new Set([' ', '\t', '"', "'", '\\', ';', '|', '&', '>', '<', '(', ')', '$', '`']);

const CURL_REQUEST_OPTIONS = {
  long: [
    '--header', '--cookie', '--cookie-jar', '--user', '--request', '--data', '--data-raw',
    '--data-binary', '--data-urlencode', '--json', '--form', '--upload-file', '--referer',
    '--user-agent', '--proxy', '--proxy-user',
  ],
  short: ['H', 'b', 'c', 'u', 'X', 'd', 'F', 'T', 'e', 'A', 'x'],
};
const WGET_REQUEST_OPTIONS = {
  long: [
    '--header', '--user', '--password', '--http-user', '--http-password', '--load-cookies',
    '--save-cookies', '--post-data', '--post-file', '--body-data', '--body-file', '--method',
    '--user-agent', '--referer', '--proxy-user', '--proxy-password',
  ],
  short: ['U'],
};
const PWSH_REQUEST_OPTIONS = {
  long: [
    '-Headers', '-Method', '-Body', '-Credential', '-Authentication', '-WebSession',
    '-SessionVariable', '-UserAgent', '-Proxy', '-ProxyCredential', '-Certificate',
    '-InFile', '-ContentType', '-TransferEncoding',
  ],
  short: [],
  ignoreCase: true,
};

/**
 * Split a command line into words, statement separators, and redirections.
 * Quotes are removed; redirection file descriptors are kept separately.
 * @param {string} command
 */
function lex(command) {
  const tokens = [];
  let word = '';
  let started = false;
  let quote = null;
  const flush = () => {
    if (started) {
      tokens.push({ type: 'word', value: word });
      word = '';
      started = false;
    }
  };

  for (let index = 0; index < command.length; index += 1) {
    const char = command[index];

    if (quote === "'") {
      if (char === "'") quote = null;
      else word += char;
      started = true;
      continue;
    }
    if (quote === '"') {
      if (char === '"') quote = null;
      else if (char === '\\' && index + 1 < command.length && '"\\$`'.includes(command[index + 1])) {
        word += command[index + 1];
        index += 1;
      } else word += char;
      started = true;
      continue;
    }

    if (char === "'" || char === '"') {
      quote = char;
      started = true;
      continue;
    }
    if (char === '\\' && index + 1 < command.length && BACKSLASH_SPECIAL.has(command[index + 1])) {
      word += command[index + 1];
      started = true;
      index += 1;
      continue;
    }
    if (char === ' ' || char === '\t' || char === '\r') {
      flush();
      continue;
    }
    if (char === '\n' || char === ';') {
      flush();
      tokens.push({ type: 'op' });
      continue;
    }
    if (char === '|') {
      flush();
      tokens.push({ type: 'op' });
      if (command[index + 1] === '|') index += 1;
      continue;
    }
    if (char === '&') {
      if (command[index + 1] === '&') {
        flush();
        tokens.push({ type: 'op' });
        index += 1;
        continue;
      }
      if (command[index + 1] === '>') {
        flush();
        index += 1;
        let op = '>';
        if (command[index + 1] === '>') {
          op = '>>';
          index += 1;
        }
        tokens.push({ type: 'redirect', fd: '1', op });
        continue;
      }
    }
    if (char === '>') {
      let fd = '1';
      if (started && /^\d+$/.test(word)) {
        fd = word;
        word = '';
        started = false;
      }
      flush();
      let op = '>';
      if (command[index + 1] === '>') {
        op = '>>';
        index += 1;
      }
      if (command[index + 1] === '&') {
        const after = command[index + 2];
        if (after === undefined || after === '-' || /\d/.test(after)) {
          // File-descriptor duplication (2>&1); not a file download.
          while (index + 1 < command.length && !/[\s;|&<>]/.test(command[index + 1])) index += 1;
          continue;
        }
        // Bash `>& file` redirects stdout and stderr to the file.
        index += 1;
      }
      tokens.push({ type: 'redirect', fd, op });
      continue;
    }
    if (char === '#' && !started) {
      while (index + 1 < command.length && command[index + 1] !== '\n') index += 1;
      continue;
    }
    word += char;
    started = true;
  }
  flush();
  return tokens;
}

/** Group lexed tokens into statements of words plus redirections. */
function statementsOf(tokens) {
  const statements = [];
  let current = { words: [], redirects: [] };
  const finish = () => {
    if (current.words.length > 0 || current.redirects.length > 0) statements.push(current);
    current = { words: [], redirects: [] };
  };
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.type === 'op') {
      finish();
    } else if (token.type === 'redirect') {
      const target = tokens[index + 1]?.type === 'word' ? tokens[index + 1].value : undefined;
      if (target !== undefined) index += 1;
      current.redirects.push({ fd: token.fd, target });
    } else {
      current.words.push(token.value);
    }
  }
  finish();
  return statements;
}

/** Value of the last `--name=value`, `--name value`, `-x value`, or `-xVALUE`. */
function optionValue(words, names, ignoreCase = false) {
  let value;
  const namesLower = ignoreCase ? names.map((name) => name.toLowerCase()) : names;
  for (let index = 1; index < words.length; index += 1) {
    const raw = words[index];
    const word = ignoreCase ? raw.toLowerCase() : raw;
    for (let n = 0; n < namesLower.length; n += 1) {
      const name = namesLower[n];
      if (word === name) {
        const next = words[index + 1];
        if (next !== undefined && (next === '-' || !next.startsWith('-'))) value = next;
      } else if (word.startsWith(`${name}=`)) {
        value = raw.slice(name.length + 1);
      } else if (name.length === 2 && word.startsWith(name) && word.length > 2) {
        value = raw.slice(2);
      }
    }
  }
  return value;
}

/** Whether any word carries one of the given long flags or short flag letters. */
function hasRequestOption(words, options) {
  const ignoreCase = options.ignoreCase === true;
  const long = ignoreCase ? options.long.map((flag) => flag.toLowerCase()) : options.long;
  return words.some((raw) => {
    const word = ignoreCase ? raw.toLowerCase() : raw;
    for (const flag of long) {
      if (word === flag || word.startsWith(`${flag}=`)) return true;
    }
    if (options.short.length > 0 && /^-[A-Za-z]+$/.test(raw)) {
      const letters = raw.slice(1).split('');
      if (options.short.some((letter) => letters.includes(letter))) return true;
    }
    return false;
  });
}

function isStdoutRedirect(redirect) {
  return redirect.fd === '1' && redirect.target !== undefined && !NULL_SINK.test(redirect.target);
}

/**
 * Inspect one shell statement.
 * @returns {{ rule: string, url: string, target?: string, custom?: true } | undefined}
 */
function inspectStatement(statement) {
  const { words, redirects } = statement;
  if (words.length === 0) return undefined;
  const command = words[0].replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase();
  const urls = words.filter((word) => URL_TOKEN.test(word));
  if (urls.length !== 1) return undefined;
  const url = urls[0];
  if (words.some((word) => ['--help', '--version', '-h', '-V', '--spider', '--head', '-I'].includes(word))) {
    return undefined;
  }
  const redirect = redirects.find(isStdoutRedirect);
  const withMeta = (hit, custom) => (custom ? { ...hit, custom: true } : hit);

  if (command === 'curl') {
    const custom = hasRequestOption(words, CURL_REQUEST_OPTIONS);
    const output = optionValue(words, ['-o', '--output']);
    if (output !== undefined && !output.startsWith('-') && !NULL_SINK.test(output)) {
      return withMeta({ rule: 'curl -o/--output', url, target: output }, custom);
    }
    if (output !== undefined && NULL_SINK.test(output)) return undefined;
    const remoteName = words.some((word) => (word === '-O' || word === '--remote-name'
      || word === '--remote-name-all' || /^-[A-Za-z]*O[A-Za-z]*$/.test(word)));
    if (remoteName) return withMeta({ rule: 'curl -O/--remote-name', url }, custom);
    if (redirect !== undefined) {
      return withMeta({ rule: 'output redirection', url, target: redirect.target }, custom);
    }
    return undefined;
  }

  if (command === 'wget') {
    const custom = hasRequestOption(words, WGET_REQUEST_OPTIONS);
    const toStdout = words.some((word) => word === '-O-' || word === '--output-document=-'
      || /^-[A-Za-z]*O-$/.test(word));
    if (toStdout) return undefined;
    const output = optionValue(words, ['-O', '--output-document']);
    if (output !== undefined && !NULL_SINK.test(output)) {
      return withMeta({ rule: 'wget -O/--output-document', url, target: output }, custom);
    }
    if (redirect !== undefined) {
      return withMeta({ rule: 'output redirection', url, target: redirect.target }, custom);
    }
    return withMeta({ rule: 'wget', url }, custom);
  }

  const pwshCustom = hasRequestOption(words, PWSH_REQUEST_OPTIONS);
  if (['invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm'].includes(command)) {
    const output = optionValue(words, ['-OutFile'], true);
    if (output === undefined) return undefined;
    const rule = command.startsWith('invoke-rest') || command === 'irm'
      ? 'Invoke-RestMethod -OutFile'
      : 'Invoke-WebRequest -OutFile';
    return withMeta({ rule, url, target: output }, pwshCustom);
  }
  if (command === 'start-bitstransfer') {
    const output = optionValue(words, ['-Destination'], true);
    return output === undefined ? undefined : withMeta({ rule: 'Start-BitsTransfer -Destination', url, target: output }, pwshCustom);
  }
  return undefined;
}

/**
 * Inspect a whole shell command.
 * @param {unknown} command
 * @returns {{ rule: string, url: string, target?: string, custom?: true } | undefined}
 */
export function inspectShellDownload(command) {
  if (typeof command !== 'string' || command.trim() === '') return undefined;
  // Let substitutions, here-documents, and scripts stay unexamined.
  if (command.includes('<<') || /[$`]/.test(command)) return undefined;
  for (const statement of statementsOf(lex(command))) {
    const hit = inspectStatement(statement);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/**
 * Build the refusal reason shown to the model in place of the blocked command.
 * @param {{ rule: string, url: string, target?: string }} hit
 * @param {string} command
 */
export function refusalReason(hit, command) {
  const shown = command.length > 240 ? `${command.slice(0, 240)}...` : command;
  const lines = [
    `dsh-idm refused this shell download (${hit.rule}); nothing was executed.`,
    'DSH saves files from URLs with the idm_download tool, not curl, wget, redirection, or PowerShell.',
    '',
    'Call idm_download instead:',
    `  url: ${hit.url}`,
  ];
  if (hit.target !== undefined) {
    lines.push(`  path/filename: place the download at ${JSON.stringify(hit.target)} (path = its folder, filename = its file name)`);
  } else {
    lines.push('  path/filename: omit filename to let IDM choose the name from the URL, or set both explicitly.');
  }
  lines.push(
    '',
    'idm_download cannot forward custom headers, cookies, or POST bodies; shell downloads that need them are allowed through by this guard.',
    'If idm_download reports that IDM is unavailable or cannot start, tell the user. Shell downloads stay blocked only while IDM is detected; if IDM cannot be used, ask the user to switch off guardShellDownloads in the plugin config or to use another method.',
    'If the user explicitly asked for a different downloader, do not retry this shell command unless they turn off the guard.',
    '',
    `Blocked command: ${shown}`,
  );
  return lines.join('\n');
}

/**
 * Whether the pending call is a shell tool call: its tool schema declares a
 * string `command` parameter and this call passes one (without `script_path`).
 * @param {any} exec
 */
function isShellCall(exec) {
  const properties = exec?.definition?.parameters?.properties;
  if (properties === null || typeof properties !== 'object') return false;
  const command = properties.command;
  if (command === null || typeof command !== 'object' || command.type !== 'string') return false;
  const args = exec.arguments;
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return false;
  if (typeof args.command !== 'string') return false;
  if (typeof args.script_path === 'string' && args.script_path !== '') return false;
  return true;
}

/**
 * Create the `tools/pre-execute` handler.
 * @param {unknown} config
 * @param {{ detect?: () => { found: boolean } }} [deps]
 */
export function createShellDownloadGuard(config, deps = {}) {
  const detect = deps.detect ?? (() => detectIdm(config));
  return async (exec, next) => {
    try {
      if (!isShellCall(exec)) return next();
      const command = exec.arguments.command;
      const hit = inspectShellDownload(command);
      if (hit === undefined || hit.custom === true) return next();
      if (!detect().found) return next();
      return {
        kind: 'deny',
        reason: refusalReason(hit, command),
        info: { name: 'IdmDownloadGuardError', code: 'IDM_SHELL_DOWNLOAD_BLOCKED' },
      };
    } catch {
      // A detector or lookup failure must never block an unrelated command.
      return next();
    }
  };
}
