import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createShellDownloadGuard,
  inspectShellDownload,
  refusalReason,
} from '../lib/guard.js';

const URL_A = 'https://example.com/a.zip';
const URL_B = 'https://example.com/b.zip';

function shellCall(command, extra = {}) {
  return {
    name: 'some_shell_tool',
    definition: {
      name: 'some_shell_tool',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string' },
          script_path: { type: 'string' },
        },
      },
    },
    arguments: { command, ...extra },
  };
}

test('inspectShellDownload detects curl disk writes only', () => {
  assert.deepEqual(inspectShellDownload(`curl -o a.zip ${URL_A}`), { rule: 'curl -o/--output', url: URL_A, target: 'a.zip' });
  assert.equal(inspectShellDownload(`curl --output=a.zip ${URL_A}`).target, 'a.zip');
  assert.equal(inspectShellDownload(`curl -oa.zip ${URL_A}`).target, 'a.zip');
  assert.deepEqual(inspectShellDownload(`curl -O ${URL_A}`), { rule: 'curl -O/--remote-name', url: URL_A });
  assert.equal(inspectShellDownload(`curl -sSL -o "my file.zip" ${URL_A}`).target, 'my file.zip');
  assert.deepEqual(inspectShellDownload(`curl ${URL_A} > a.zip`), { rule: 'output redirection', url: URL_A, target: 'a.zip' });
  assert.deepEqual(inspectShellDownload(`curl ${URL_A} >a.zip`), { rule: 'output redirection', url: URL_A, target: 'a.zip' });
  assert.deepEqual(inspectShellDownload(`cd /tmp && curl -o a.zip ${URL_A}`), {
    rule: 'curl -o/--output',
    url: URL_A,
    target: 'a.zip',
  });
  // Reading to stdout or a pipe is not a disk download.
  assert.equal(inspectShellDownload(`curl ${URL_A}`), undefined);
  assert.equal(inspectShellDownload(`curl -s ${URL_A} | head`), undefined);
  assert.equal(inspectShellDownload(`curl -o - ${URL_A}`), undefined);
  assert.equal(inspectShellDownload(`curl -o /dev/null ${URL_A}`), undefined);
  assert.equal(inspectShellDownload(`curl -I ${URL_A}`), undefined);
  assert.equal(inspectShellDownload(`curl -o out.zip ${URL_A} ${URL_B}`), undefined);
  // A stderr redirect is not the downloaded file.
  assert.equal(inspectShellDownload(`curl ${URL_A} 2>err.log`), undefined);
  assert.equal(inspectShellDownload(`curl ${URL_A} 2>&1`), undefined);
  assert.deepEqual(inspectShellDownload(`curl ${URL_A} >& a.zip`), { rule: 'output redirection', url: URL_A, target: 'a.zip' });
  assert.deepEqual(inspectShellDownload(`curl ${URL_A} >| a.zip`), { rule: 'output redirection', url: URL_A, target: 'a.zip' });
});

test('inspectShellDownload detects wget disk writes only', () => {
  assert.deepEqual(inspectShellDownload(`wget -O a.zip ${URL_A}`), { rule: 'wget -O/--output-document', url: URL_A, target: 'a.zip' });
  assert.deepEqual(inspectShellDownload(`wget ${URL_A}`), { rule: 'wget', url: URL_A });
  assert.equal(inspectShellDownload(`wget -qO- ${URL_A} | tar xz`), undefined);
  assert.equal(inspectShellDownload(`wget --output-document=- ${URL_A}`), undefined);
  assert.equal(inspectShellDownload(`wget -O a.zip ${URL_A} && echo ok`).target, 'a.zip');
});

test('inspectShellDownload detects PowerShell download-to-file cmdlets', () => {
  assert.deepEqual(inspectShellDownload(`iwr ${URL_A} -OutFile a.zip`), { rule: 'Invoke-WebRequest -OutFile', url: URL_A, target: 'a.zip' });
  assert.deepEqual(inspectShellDownload(`Invoke-WebRequest -Uri ${URL_A} -outfile "a.zip"`), {
    rule: 'Invoke-WebRequest -OutFile',
    url: URL_A,
    target: 'a.zip',
  });
  assert.deepEqual(inspectShellDownload(`Invoke-RestMethod ${URL_A} -OutFile a.zip`), { rule: 'Invoke-RestMethod -OutFile', url: URL_A, target: 'a.zip' });
  assert.deepEqual(inspectShellDownload(`Start-BitsTransfer -Source ${URL_A} -Destination a.zip`), {
    rule: 'Start-BitsTransfer -Destination',
    url: URL_A,
    target: 'a.zip',
  });
  // Returning data to the caller is not a disk download.
  assert.equal(inspectShellDownload(`Invoke-RestMethod ${URL_A}`), undefined);
  assert.equal(inspectShellDownload(`iwr ${URL_A}`), undefined);
});

test('PowerShell dialect recognizes variables, abbreviations, and line continuations', () => {
  assert.deepEqual(
    inspectShellDownload(`Invoke-WebRequest ${URL_A} -OutFile "$env:TEMP\\a.zip"`, { dialect: 'pwsh' }),
    { rule: 'Invoke-WebRequest -OutFile', url: URL_A, target: '$env:TEMP\\a.zip' },
  );
  assert.equal(
    inspectShellDownload(`$ProgressPreference = 'SilentlyContinue'; iwr ${URL_A} -OutFile $env:TEMP\\a.zip`, { dialect: 'pwsh' }).target,
    '$env:TEMP\\a.zip',
  );
  assert.equal(inspectShellDownload(`iwr ${URL_A} -Out a.zip`, { dialect: 'pwsh' }).target, 'a.zip');
  assert.equal(inspectShellDownload(`iwr ${URL_A} -OutF a.zip`, { dialect: 'pwsh' }).target, 'a.zip');
  assert.equal(inspectShellDownload(`iwr ${URL_A} -OutFile:a.zip`, { dialect: 'pwsh' }).target, 'a.zip');
  assert.equal(
    inspectShellDownload(`Invoke-WebRequest \`\n  -Uri ${URL_A} \`\n  -OutFile a.zip`, { dialect: 'pwsh' }).target,
    'a.zip',
  );
  assert.equal(
    inspectShellDownload(`Start-BitsTransfer -Source ${URL_A} -Dest a.zip`, { dialect: 'pwsh' }).rule,
    'Start-BitsTransfer -Destination',
  );
  // Without the PowerShell dialect the same $-variable command stays unexamined.
  assert.equal(inspectShellDownload(`Invoke-WebRequest ${URL_A} -OutFile $env:TEMP\\a.zip`), undefined);
});

test('PowerShell aliases curl/wget with -OutFile are recognized in pwsh dialect', () => {
  assert.deepEqual(
    inspectShellDownload(`curl ${URL_A} -OutFile a.zip`, { dialect: 'pwsh' }),
    { rule: 'Invoke-WebRequest -OutFile (PowerShell curl/wget alias)', url: URL_A, target: 'a.zip' },
  );
  assert.deepEqual(
    inspectShellDownload(`wget ${URL_A} -Out b.zip`, { dialect: 'pwsh' }),
    { rule: 'Invoke-WebRequest -OutFile (PowerShell curl/wget alias)', url: URL_A, target: 'b.zip' },
  );
});

test('powershell/pwsh wrapper commands are decoded and inspected', () => {
  assert.equal(
    inspectShellDownload(`powershell.exe -NoProfile -Command 'iwr ${URL_A} -OutFile $env:TEMP\\a.zip'`).target,
    '$env:TEMP\\a.zip',
  );
  assert.equal(
    inspectShellDownload(`pwsh -NoProfile -c "wget ${URL_A} -Out a.zip"`).target,
    'a.zip',
  );
  const encoded = Buffer.from(`Invoke-WebRequest ${URL_A} -OutFile a.zip`, 'utf16le').toString('base64');
  assert.equal(
    inspectShellDownload(`powershell -NoProfile -EncodedCommand ${encoded}`).target,
    'a.zip',
  );
  assert.equal(inspectShellDownload('powershell -NoProfile -File download.ps1'), undefined);
});

test('inspectShellDownload ignores scripts, substitutions, and unrelated commands', () => {
  assert.equal(inspectShellDownload('bash download.sh'), undefined);
  assert.equal(inspectShellDownload('node download.cjs --help'), undefined);
  assert.equal(inspectShellDownload(`curl -o a.zip ${URL_A} # comment`).target, 'a.zip');
  assert.equal(inspectShellDownload(`cat <<EOF > a.sh\ncurl -o a.zip ${URL_A}\nEOF`), undefined);
  assert.equal(inspectShellDownload(`echo $(wget ${URL_A})`), undefined);
  assert.equal(inspectShellDownload(''), undefined);
  assert.equal(inspectShellDownload(undefined), undefined);
  assert.equal(inspectShellDownload('curl -o a.zip file:///C:/a.txt'), undefined);
});

test('combined curl/wget short flags and stdout targets are handled correctly', () => {
  assert.equal(inspectShellDownload(`curl -sSLo a.zip ${URL_A}`).target, 'a.zip');
  assert.equal(inspectShellDownload(`curl -sSLoa.zip ${URL_A}`).target, 'a.zip');
  assert.equal(inspectShellDownload(`curl -4o a.zip ${URL_A}`).target, 'a.zip');
  assert.equal(inspectShellDownload(`curl -6Lo a.zip ${URL_A}`).target, 'a.zip');
  assert.equal(inspectShellDownload(`curl -sSLO ${URL_A}`).rule, 'curl -O/--remote-name');
  assert.equal(inspectShellDownload(`curl -4O ${URL_A}`).rule, 'curl -O/--remote-name');
  assert.equal(inspectShellDownload(`curl -4LO ${URL_A}`).rule, 'curl -O/--remote-name');
  assert.equal(inspectShellDownload(`wget -qO a.zip ${URL_A}`).target, 'a.zip');
  assert.equal(inspectShellDownload(`wget -4O a.zip ${URL_A}`).target, 'a.zip');
  assert.equal(inspectShellDownload(`wget -O a.zip ${URL_A}`).target, 'a.zip');
  // A parameter value that happens to look like -o must not become the output flag.
  assert.equal(inspectShellDownload(`curl -w -o ${URL_A}`), undefined);
  // Attached values of short options (which may contain the letter o) are not flags.
  assert.equal(inspectShellDownload(`curl -HContent-Type:application/json ${URL_A}`), undefined);
  assert.equal(inspectShellDownload(`curl -dfoo=bar ${URL_A}`), undefined);
  assert.equal(inspectShellDownload(`curl -wfoo ${URL_A}`), undefined);
  assert.equal(inspectShellDownload(`curl -Ao ${URL_A}`), undefined);
  // Writing to stdout or a null device is not a disk download.
  assert.equal(inspectShellDownload(`wget -O - ${URL_A}`), undefined);
  assert.equal(inspectShellDownload(`wget -O /dev/null ${URL_A}`), undefined);
  assert.equal(inspectShellDownload(`wget --output-document - ${URL_A}`), undefined);
  assert.equal(inspectShellDownload(`wget -qO - ${URL_A}`), undefined);
  assert.equal(inspectShellDownload(`wget -qO- ${URL_A} | tar xz`), undefined);
});

test('downloads piped into tee, Out-File, Set-Content, or redirection are blocked', () => {
  assert.equal(inspectShellDownload(`curl ${URL_A} | tee a.zip`).target, 'a.zip');
  assert.equal(inspectShellDownload(`wget -O - ${URL_A} | tee a.zip`).target, 'a.zip');
  assert.equal(inspectShellDownload(`curl ${URL_A} | cat > a.zip`).target, 'a.zip');
  assert.equal(
    inspectShellDownload(`Invoke-WebRequest ${URL_A} | Out-File a.zip`, { dialect: 'pwsh' }).target,
    'a.zip',
  );
  assert.equal(
    inspectShellDownload(`Invoke-WebRequest ${URL_A} | Set-Content -Path a.zip`, { dialect: 'pwsh' }).target,
    'a.zip',
  );
  assert.equal(
    inspectShellDownload(`curl ${URL_A} | Out-File -FilePath a.zip`, { dialect: 'pwsh' }).target,
    'a.zip',
  );
  // Piping to stdout/null, a non-download source, or a custom-request source stays allowed.
  assert.equal(inspectShellDownload(`curl ${URL_A} | tee -`), undefined);
  assert.equal(inspectShellDownload(`curl ${URL_A} | tee /dev/null`), undefined);
  assert.equal(inspectShellDownload(`echo ${URL_A} | tee log.txt`), undefined);
  assert.equal(inspectShellDownload(`curl -H "Authorization: Bearer x" ${URL_A} | tee a.zip`), undefined);
  // Processed output (transformed by an intermediate command) is not a raw download.
  assert.equal(inspectShellDownload(`curl ${URL_A} | gzip > a.gz`), undefined);
  assert.equal(inspectShellDownload(`curl ${URL_A} | jq . > a.json`), undefined);
  assert.equal(inspectShellDownload(`curl ${URL_A} | head -c 100 > preview.txt`), undefined);
  assert.equal(inspectShellDownload(`curl ${URL_A} | gzip | tee a.gz`), undefined);
});

test('shell downloads needing headers, cookies, auth, or POST bodies are marked custom and allowed', async () => {
  assert.equal(inspectShellDownload(`curl -H "Authorization: Bearer x" -o a.zip ${URL_A}`).custom, true);
  assert.equal(inspectShellDownload(`curl -b "sid=1" -o a.zip ${URL_A}`).custom, true);
  assert.equal(inspectShellDownload(`curl -X POST -d 'a=1' -o a.zip ${URL_A}`).custom, true);
  assert.equal(inspectShellDownload(`curl -sSL -A "Mozilla/5.0" -o a.zip ${URL_A}`).custom, true);
  assert.equal(inspectShellDownload(`wget --header="X-Token: 1" -O a.zip ${URL_A}`).custom, true);
  assert.equal(inspectShellDownload(`wget -U "Mozilla/5.0" -O a.zip ${URL_A}`).custom, true);
  assert.equal(inspectShellDownload(`iwr ${URL_A} -OutFile a.zip -Headers @{ Authorization = "Bearer x" }`).custom, true);
  assert.equal(inspectShellDownload(`Invoke-WebRequest ${URL_A} -OutFile a.zip -Method Post -Body "a=1"`).custom, true);
  assert.equal(inspectShellDownload(`Invoke-WebRequest ${URL_A} -OutFile a.zip -Method Get`, { dialect: 'pwsh' }).custom, undefined);
  assert.equal(inspectShellDownload(`Invoke-WebRequest ${URL_A} -OutFile a.zip -Method:Post`, { dialect: 'pwsh' }).custom, true);
  // Plain downloads keep custom undefined.
  assert.equal(inspectShellDownload(`curl -sSL -o a.zip ${URL_A}`).custom, undefined);
  assert.equal(inspectShellDownload(`wget -q -O a.zip ${URL_A}`).custom, undefined);

  let nextCalls = 0;
  const next = async () => {
    nextCalls += 1;
    return { kind: 'allow' };
  };
  const guard = createShellDownloadGuard({}, { detect: () => ({ found: true }) });
  for (const command of [
    `curl -H "Authorization: Bearer x" -o a.zip ${URL_A}`,
    `wget --header="X-Token: 1" -O a.zip ${URL_A}`,
    `iwr ${URL_A} -OutFile a.zip -Headers @{ Authorization = "Bearer x" }`,
  ]) {
    assert.deepEqual(await guard(shellCall(command), next), { kind: 'allow' }, command);
  }
  assert.equal(nextCalls, 3);
});

test('the guard denies disk-writing shell calls and delegates the rest', async () => {
  let nextCalls = 0;
  const next = async () => {
    nextCalls += 1;
    return { kind: 'allow' };
  };
  const guard = createShellDownloadGuard({}, { detect: () => ({ found: true }) });

  const decision = await guard(shellCall(`curl -o a.zip ${URL_A}`), next);
  assert.equal(decision.kind, 'deny');
  assert.equal(decision.info.code, 'IDM_SHELL_DOWNLOAD_BLOCKED');
  assert.match(decision.reason, /idm_download/);
  assert.match(decision.reason, new RegExp(URL_A.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(nextCalls, 0);

  // Calls that are not shell downloads are allowed through.
  const nonShell = {
    name: 'idm_download',
    definition: {
      name: 'idm_download',
      parameters: { type: 'object', properties: { url: { type: 'string' } } },
    },
    arguments: { url: URL_A },
  };
  const noDefinition = { name: 'anything', arguments: { command: `curl -o a.zip ${URL_A}` } };
  assert.deepEqual(await guard(nonShell, next), { kind: 'allow' });
  assert.deepEqual(await guard(noDefinition, next), { kind: 'allow' });
  assert.deepEqual(await guard(shellCall(`curl ${URL_A}`), next), { kind: 'allow' });
  assert.deepEqual(await guard(shellCall(`wget ${URL_A}`, { script_path: 'x.sh' }), next), { kind: 'allow' });
  assert.deepEqual(await guard(shellCall(7), next), { kind: 'allow' });
  assert.equal(nextCalls, 5);
});

test('the guard gives PowerShell tools the pwsh dialect', async () => {
  const next = async () => ({ kind: 'allow' });
  const guard = createShellDownloadGuard({}, { detect: () => ({ found: true }) });
  const pwshCall = {
    name: 'pwsh',
    definition: {
      name: 'pwsh',
      description: 'Execute PowerShell commands',
      parameters: { type: 'object', properties: { command: { type: 'string' } } },
    },
    arguments: { command: `Invoke-WebRequest ${URL_A} -OutFile "$env:TEMP\\a.zip"` },
  };
  const decision = await guard(pwshCall, next);
  assert.equal(decision.kind, 'deny');
  assert.equal(decision.info.code, 'IDM_SHELL_DOWNLOAD_BLOCKED');
  assert.match(decision.reason, /\$env:TEMP/);

  const quotedWrapper = shellCall(`powershell.exe -NoProfile -Command 'iwr ${URL_A} -OutFile $env:TEMP\\a.zip'`);
  assert.equal((await guard(quotedWrapper, next)).kind, 'deny');
});

test('refusalReason names the URL, target, and the alternative tool', () => {
  const reason = refusalReason(
    { rule: 'curl -o/--output', url: URL_A, target: 'D:\\Downloads\\a.zip' },
    `curl -o D:\\Downloads\\a.zip ${URL_A}`,
  );
  assert.match(reason, /curl -o\/--output/);
  assert.match(reason, /idm_download/);
  assert.match(reason, /D:\\\\Downloads\\\\a\.zip/);
  assert.match(reason, /cannot forward custom headers/);
  assert.match(reason, /guardShellDownloads/);
  const noTarget = refusalReason({ rule: 'wget', url: URL_A }, `wget ${URL_A}`);
  assert.match(noTarget, /omit filename/);
});

test('createShellDownloadGuard only refuses shell downloads while IDM is usable', async () => {
  let nextCalls = 0;
  const next = async () => {
    nextCalls += 1;
    return { kind: 'allow' };
  };
  const exec = shellCall(`curl -o a.zip ${URL_A}`);

  const withIdm = createShellDownloadGuard({}, { detect: () => ({ found: true }) });
  const denied = await withIdm(exec, next);
  assert.equal(denied.kind, 'deny');
  assert.equal(denied.info.code, 'IDM_SHELL_DOWNLOAD_BLOCKED');

  const withoutIdm = createShellDownloadGuard({}, { detect: () => ({ found: false }) });
  assert.deepEqual(await withoutIdm(exec, next), { kind: 'allow' });

  const brokenDetect = createShellDownloadGuard({}, {
    detect: () => {
      throw new Error('registry unavailable');
    },
  });
  assert.deepEqual(await brokenDetect(exec, next), { kind: 'allow' });

  // Non-download commands still reach next() even when IDM is available.
  assert.deepEqual(await withIdm(shellCall('echo hi'), next), { kind: 'allow' });
  assert.equal(nextCalls, 3);
});
