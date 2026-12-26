/**
 * Shell download guard: while IDM is available, refuse shell commands that save
 * an HTTP(S)/FTP download to disk and point the model at idm_download instead.
 * Ambiguous commands and requests needing headers/cookies/POST are allowed.
 * A workflow preference, not a security boundary.
 */
import { detectIdmAsync } from './idm.js';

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
    '-Headers', '-Body', '-Credential', '-Authentication', '-WebSession',
    '-SessionVariable', '-UserAgent', '-Proxy', '-ProxyCredential', '-Certificate',
    '-InFile', '-ContentType', '-TransferEncoding',
  ],
  short: [],
  ignoreCase: true,
};

const CURL_VALUE_OPTIONS = {
  long: [
    ...CURL_REQUEST_OPTIONS.long, '--output', '--url', '--write-out', '--dump-header',
    '--connect-timeout', '--max-time', '--retry', '--retry-delay', '--limit-rate', '--output-dir', '--range',
  ],
  short: [...CURL_REQUEST_OPTIONS.short, 'o', 'w', 'D', 'm', 'r'],
};
const WGET_VALUE_OPTIONS = {
  long: [
    ...WGET_REQUEST_OPTIONS.long, '--output-document', '--output-file', '--append-output',
    '--directory-prefix', '--tries', '--timeout', '--wait', '--limit-rate', '--input-file', '--base',
  ],
  short: [...WGET_REQUEST_OPTIONS.short, 'O', 'o', 'a', 'P', 'e', 't', 'T', 'w', 'Q', 'l', 'A', 'R', 'D', 'I', 'i', 'B'],
};

/** PowerShell parameter names accept unambiguous prefixes (`-Out`, `-OutF`, ...). */
function prefixes(name, minLength) {
  const names = [];
  for (let length = minLength; length <= name.length; length += 1) names.push(name.slice(0, length));
  return names;
}

const OUTFILE_PARAM = prefixes('-OutFile', 4);
const DESTINATION_PARAM = prefixes('-Destination', 5);
const POWERSHELLS = new Set(['powershell', 'pwsh']);
const PIPE_PASSTHROUGH = new Set(['cat', 'tee', 'tee-object', 'out-file', 'set-content', 'add-content']);

/**
 * Whether a POSIX command uses an expansion/here-document outside single quotes.
 * `$` or a backtick inside single quotes is literal and safe to inspect.
 */
function hasPosixExpansion(command) {
  let quote = null;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index];
    if (quote === "'") {
      if (char === "'") quote = null;
      continue;
    }
    if (char === '\\') {
      index += 1;
      continue;
    }
    if (char === "'" && quote === null) {
      quote = "'";
      continue;
    }
    if (char === '"') {
      quote = quote === '"' ? null : '"';
      continue;
    }
    if (char === '$' || char === '`') return true;
    if (quote === null && char === '<' && command[index + 1] === '<') return true;
  }
  return false;
}

/**
 * Split a command line into words, statement separators, and redirections.
 * Quotes are removed; redirection file descriptors are kept separately.
 * @param {string} command
 * @param {'posix' | 'pwsh'} [dialect]
 */
function lex(command, dialect = 'posix') {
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
      else if (dialect === 'pwsh' && char === '`' && index + 1 < command.length) {
        word += command[index + 1];
        index += 1;
      } else if (dialect !== 'pwsh' && char === '\\' && index + 1 < command.length && '"\\$`'.includes(command[index + 1])) {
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
    if (char === '`' && dialect === 'pwsh') {
      if (command[index + 1] === '\n') {
        index += 1;
        continue;
      }
      if (command[index + 1] === '\r' && command[index + 2] === '\n') {
        index += 2;
        continue;
      }
      if (index + 1 < command.length) {
        word += command[index + 1];
        started = true;
        index += 1;
      }
      continue;
    }
    if (dialect !== 'pwsh' && char === '\\' && index + 1 < command.length && BACKSLASH_SPECIAL.has(command[index + 1])) {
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
      tokens.push({ type: 'op', value: ';' });
      continue;
    }
    if (char === '|') {
      flush();
      if (command[index + 1] === '|') {
        index += 1;
        tokens.push({ type: 'op', value: '||' });
      } else {
        tokens.push({ type: 'op', value: '|' });
      }
      continue;
    }
    if (char === '&') {
      if (command[index + 1] === '&') {
        flush();
        tokens.push({ type: 'op', value: '&&' });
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
      } else if (command[index + 1] === '|') {
        // Bash noclobber redirect: >| FILE.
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
  let current = { words: [], redirects: [], piped: false };
  const finish = () => {
    if (current.words.length > 0 || current.redirects.length > 0) statements.push(current);
  };
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.type === 'op') {
      finish();
      current = { words: [], redirects: [], piped: token.value === '|' };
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
      } else if (word.startsWith(`${name}=`) || word.startsWith(`${name}:`)) {
        value = raw.slice(name.length + 1);
      } else if (name.length === 2 && word.startsWith(name) && word.length > 2) {
        value = raw.slice(2);
      }
    }
  }
  return value;
}

/**
 * Output option value for curl/wget, including combined short flags such as
 * `-sSLo file`, `-sSLofile`, `-qO file`, and `-qO-`.
 */
function outputOptionValue(words, longNames, shortLetter, valueOptions) {
  let value;
  for (let index = 1; index < words.length; index += 1) {
    const raw = words[index];
    let matched = false;
    for (const name of longNames) {
      if (raw === name) {
        const next = words[index + 1];
        if (next !== undefined) {
          value = next;
          index += 1;
        }
        matched = true;
      } else if (raw.startsWith(`${name}=`)) {
        value = raw.slice(name.length + 1);
        matched = true;
      }
    }
    if (matched) continue;
    if (raw.startsWith('-') && !raw.startsWith('--') && /^-[A-Za-z0-9]/.test(raw)) {
      const body = raw.slice(1);
      const at = body.indexOf(shortLetter);
      const taken = at > 0 && valueOptions !== undefined
        && [...body.slice(0, at)].some((letter) => valueOptions.short.includes(letter));
      if (at >= 0 && !taken) {
        const rest = body.slice(at + 1);
        if (rest !== '') {
          value = rest;
        } else {
          const next = words[index + 1];
          if (next !== undefined) {
            value = next;
            index += 1;
          }
        }
        continue;
      }
    }
    if (valueOptions !== undefined) {
      const isLongValue = valueOptions.long.includes(raw);
      const isShortValue = /^-[A-Za-z]$/.test(raw) && valueOptions.short.includes(raw.slice(1));
      if (isLongValue || isShortValue) index += 1;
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
    if (options.short.length > 0 && /^-[A-Za-z0-9]+$/.test(raw)) {
      const letters = raw.slice(1).split('');
      if (options.short.some((letter) => letters.includes(letter))) return true;
    }
    return false;
  });
}

/** -Method is only custom request semantics when it is not GET/HEAD. */
function hasPwshRequestOption(words) {
  if (hasRequestOption(words, PWSH_REQUEST_OPTIONS)) return true;
  for (let index = 1; index < words.length; index += 1) {
    const word = words[index].toLowerCase();
    if (word === '-method') {
      const value = String(words[index + 1] ?? '').toLowerCase();
      if (value !== '' && value !== 'get' && value !== 'head') return true;
    } else if (word.startsWith('-method=') || word.startsWith('-method:')) {
      const value = word.slice('-method'.length + 1);
      if (value !== '' && value !== 'get' && value !== 'head') return true;
    }
  }
  return false;
}

function isStdoutRedirect(redirect) {
  return redirect.fd === '1' && redirect.target !== undefined && !NULL_SINK.test(redirect.target);
}

/**
 * Inspect one shell statement.
 * @param {string} [dialect]
 * @param {number} [depth]
 * @returns {{ rule: string, url: string, target?: string, custom?: true } | undefined}
 */
function inspectStatement(statement, dialect = 'posix', depth = 0) {
  const { words, redirects } = statement;
  if (words.length === 0) return undefined;
  const command = words[0].replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase();
  const wrapped = inspectShellWrapper(command, words, depth);
  if (wrapped !== undefined) return wrapped;
  const urls = words.filter((word) => URL_TOKEN.test(word));
  if (urls.length !== 1) return undefined;
  const url = urls[0];
  if (words.some((word) => ['--help', '--version', '-h', '-V', '--spider', '--head', '-I'].includes(word))) {
    return undefined;
  }
  const redirect = redirects.find(isStdoutRedirect);
  const withMeta = (hit, custom) => (custom ? { ...hit, custom: true } : hit);
  const pwshOutFile = optionValue(words, OUTFILE_PARAM, true);
  const pwshDestination = optionValue(words, DESTINATION_PARAM, true);
  const pwshCustom = hasPwshRequestOption(words);

  if (command === 'curl') {
    if (dialect === 'pwsh' && pwshOutFile !== undefined) {
      // Windows PowerShell aliases curl/wget to Invoke-WebRequest.
      return withMeta({ rule: 'Invoke-WebRequest -OutFile (PowerShell curl/wget alias)', url, target: pwshOutFile }, pwshCustom);
    }
    const custom = hasRequestOption(words, CURL_REQUEST_OPTIONS);
    const output = outputOptionValue(words, ['-o', '--output'], 'o', CURL_VALUE_OPTIONS);
    if (output !== undefined && !output.startsWith('-') && !NULL_SINK.test(output)) {
      return withMeta({ rule: 'curl -o/--output', url, target: output }, custom);
    }
    if (output !== undefined && NULL_SINK.test(output)) return undefined;
    const remoteName = words.some((word) => (word === '-O' || word === '--remote-name'
      || word === '--remote-name-all' || /^-[A-Za-z0-9]*O[A-Za-z0-9]*$/.test(word)));
    if (remoteName) return withMeta({ rule: 'curl -O/--remote-name', url }, custom);
    if (redirect !== undefined) {
      return withMeta({ rule: 'output redirection', url, target: redirect.target }, custom);
    }
    return undefined;
  }

  if (command === 'wget') {
    if (dialect === 'pwsh' && pwshOutFile !== undefined) {
      return withMeta({ rule: 'Invoke-WebRequest -OutFile (PowerShell curl/wget alias)', url, target: pwshOutFile }, pwshCustom);
    }
    const custom = hasRequestOption(words, WGET_REQUEST_OPTIONS);
    const output = outputOptionValue(words, ['-O', '--output-document'], 'O', WGET_VALUE_OPTIONS);
    if (output !== undefined && NULL_SINK.test(output)) return undefined;
    if (output !== undefined) {
      return withMeta({ rule: 'wget -O/--output-document', url, target: output }, custom);
    }
    if (redirect !== undefined) {
      return withMeta({ rule: 'output redirection', url, target: redirect.target }, custom);
    }
    return withMeta({ rule: 'wget', url }, custom);
  }

  if (['invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm'].includes(command)) {
    if (pwshOutFile === undefined) return undefined;
    const rule = command.startsWith('invoke-rest') || command === 'irm'
      ? 'Invoke-RestMethod -OutFile'
      : 'Invoke-WebRequest -OutFile';
    return withMeta({ rule, url, target: pwshOutFile }, pwshCustom);
  }
  if (command === 'start-bitstransfer') {
    return pwshDestination === undefined ? undefined : withMeta({ rule: 'Start-BitsTransfer -Destination', url, target: pwshDestination }, pwshCustom);
  }
  return undefined;
}

/**
 * Inspect `powershell -Command ...` / `pwsh -EncodedCommand ...` wrappers by
 * decoding their inner script and inspecting it as PowerShell.
 */
function inspectShellWrapper(command, words, depth) {
  if (!POWERSHELLS.has(command) || depth >= 3) return undefined;
  for (let index = 1; index < words.length; index += 1) {
    const parameter = words[index].toLowerCase();
    if (parameter === '-command' || parameter === '-c') {
      const inner = words.slice(index + 1).join(' ').trim();
      return inner === '' ? undefined : inspectShellDownload(inner, { dialect: 'pwsh', depth: depth + 1 });
    }
    if (parameter === '-encodedcommand' || parameter === '-enc' || parameter === '-ec' || parameter === '-e') {
      const encoded = words[index + 1];
      if (typeof encoded !== 'string' || encoded === '') return undefined;
      try {
        const inner = Buffer.from(encoded, 'base64').toString('utf16le');
        return inner.trim() === '' ? undefined : inspectShellDownload(inner, { dialect: 'pwsh', depth: depth + 1 });
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function commandName(words) {
  return words[0].replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase();
}

/** The file target of a command that writes pipeline input to disk. */
function pipelineSinkTarget(words) {
  if (words.length === 0) return undefined;
  const command = commandName(words);
  if (command === 'tee' || command === 'tee-object') {
    const explicit = optionValue(words, ['-FilePath'], true);
    if (explicit !== undefined) return NULL_SINK.test(explicit) ? undefined : explicit;
    for (let index = 1; index < words.length; index += 1) {
      const word = words[index];
      if (word.startsWith('-')) continue;
      return NULL_SINK.test(word) ? undefined : word;
    }
    return undefined;
  }
  if (command === 'out-file' || command === 'set-content' || command === 'add-content') {
    const explicit = optionValue(words, command === 'out-file' ? ['-FilePath'] : ['-Path'], true);
    if (explicit !== undefined) return NULL_SINK.test(explicit) ? undefined : explicit;
    const valueFlags = new Set(['-encoding', '-width', '-inputobject', '-value', '-filter', '-include', '-exclude']);
    for (let index = 1; index < words.length; index += 1) {
      const word = words[index];
      if (valueFlags.has(word.toLowerCase())) {
        index += 1;
        continue;
      }
      if (word.startsWith('-')) continue;
      return NULL_SINK.test(word) ? undefined : word;
    }
  }
  return undefined;
}

/**
 * A downloader statement whose output goes to stdout (and could therefore be
 * piped into a file sink). Direct writes are already reported by inspectStatement.
 */
function pipelineDownloadSource(statement, dialect) {
  const { words, redirects } = statement;
  if (words.length === 0) return null;
  const command = commandName(words);
  const urls = words.filter((word) => URL_TOKEN.test(word));
  if (urls.length !== 1) return null;
  if (words.some((word) => ['--help', '--version', '-h', '-V', '--spider', '--head', '-I'].includes(word))) return null;
  if (redirects.some(isStdoutRedirect)) return null;
  const url = urls[0];

  if (command === 'curl') {
    if (dialect === 'pwsh' && optionValue(words, OUTFILE_PARAM, true) !== undefined) return null;
    const custom = hasRequestOption(words, CURL_REQUEST_OPTIONS);
    const output = outputOptionValue(words, ['-o', '--output'], 'o', CURL_VALUE_OPTIONS);
    if (output !== undefined && !NULL_SINK.test(output)) return null;
    if (words.some((word) => word === '-O' || word === '--remote-name'
      || word === '--remote-name-all' || /^-[A-Za-z0-9]*O[A-Za-z0-9]*$/.test(word))) return null;
    return { url, custom };
  }
  if (command === 'wget') {
    if (dialect === 'pwsh' && optionValue(words, OUTFILE_PARAM, true) !== undefined) return null;
    const custom = hasRequestOption(words, WGET_REQUEST_OPTIONS);
    const output = outputOptionValue(words, ['-O', '--output-document'], 'O', WGET_VALUE_OPTIONS);
    if (output !== undefined && !NULL_SINK.test(output)) return null;
    return { url, custom };
  }
  if (['invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm'].includes(command)) {
    if (optionValue(words, OUTFILE_PARAM, true) !== undefined) return null;
    return { url, custom: hasPwshRequestOption(words) };
  }
  return null;
}

/**
 * Inspect a whole shell command.
 * @param {unknown} command
 * @param {{ dialect?: 'posix' | 'pwsh', depth?: number }} [options]
 * @returns {{ rule: string, url: string, target?: string, custom?: true } | undefined}
 */
export function inspectShellDownload(command, options = {}) {
  if (typeof command !== 'string' || command.trim() === '') return undefined;
  const dialect = options.dialect === 'pwsh' ? 'pwsh' : 'posix';
  const depth = Number.isInteger(options.depth) ? options.depth : 0;
  if (dialect === 'pwsh') {
    // Here-strings carry script text; do not treat their body as executed commands.
    if (/@"\s*\r?\n|@'\s*\r?\n/.test(command)) return undefined;
  } else if (hasPosixExpansion(command)) {
    // Let substitutions, here-documents, and scripts stay unexamined.
    return undefined;
  }
  let pipelineSource = null;
  for (const statement of statementsOf(lex(command, dialect))) {
    const hit = inspectStatement(statement, dialect, depth);
    if (hit !== undefined) return hit;
    if (!statement.piped) {
      pipelineSource = pipelineDownloadSource(statement, dialect);
    } else {
      const sink = pipelineSinkTarget(statement.words);
      if (sink !== undefined && pipelineSource !== null && !pipelineSource.custom) {
        return {
          rule: `pipeline to ${commandName(statement.words)}`,
          url: pipelineSource.url,
          target: sink,
        };
      }
      const pipelineRedirect = statement.redirects.find(isStdoutRedirect);
      if (pipelineRedirect !== undefined && pipelineSource !== null && !pipelineSource.custom
        && PIPE_PASSTHROUGH.has(commandName(statement.words))) {
        return {
          rule: 'pipeline to output redirection',
          url: pipelineSource.url,
          target: pipelineRedirect.target,
        };
      }
      if (!PIPE_PASSTHROUGH.has(commandName(statement.words))) {
        // A processing command (gzip, jq, sed, head, ...) transforms the stream;
        // the resulting file is no longer the raw download IDM would fetch.
        pipelineSource = null;
      }
      if (pipelineSource === null) pipelineSource = pipelineDownloadSource(statement, dialect);
    }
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

/** PowerShell shell tools use a different lexer (backtick escaping, `$` variables). */
function shellDialect(exec) {
  const name = String(exec?.name ?? '').toLowerCase();
  const description = String(exec?.definition?.description ?? '').toLowerCase();
  if (name.includes('pwsh') || name.includes('powershell') || description.includes('powershell') || description.includes('pwsh')) {
    return 'pwsh';
  }
  return 'posix';
}

/**
 * Create the `tools/pre-execute` handler.
 * @param {unknown} config
 * @param {{ detect?: () => { found: boolean } }} [deps]
 */
export function createShellDownloadGuard(config, deps = {}) {
  const detect = deps.detect ?? (() => detectIdmAsync(config));
  return async (exec, next) => {
    try {
      if (!isShellCall(exec)) return next();
      const command = exec.arguments.command;
      const hit = inspectShellDownload(command, { dialect: shellDialect(exec) });
      if (hit === undefined || hit.custom === true) return next();
      if (!(await detect()).found) return next();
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
