# dsh-idm

Let DeepSeek Harness (DSH) hand file downloads to **Internet Download Manager (IDM)** on Windows.

[中文 README](README.md)

## What it does

- **`idm_download`**: hands a download URL to the local IDM installation, optionally choosing a destination folder, a file name, and whether to start immediately or only add the link to IDM's queue; returns the task id for later progress checks.
- **`idm_list`**: lists IDM download tasks, newest first, with status (downloading, queued, completed, stopped/cancelled, failed), file name, progress, speed, and save path; can filter by status and limit the count.
- **`idm_progress`**: shows one task's status, downloaded and total size, percentage, current speed, remaining time, save path, URL, and last error/message; completed tasks are checked on disk for existence and matching size.
- **`idm_status`**: reports whether IDM is installed, its version, the `IDMan.exe` path, and whether IDM is running.
- **Prefers IDM automatically**: while the plugin is enabled, DSH receives tool guidance to use `idm_download` instead of `curl`, `wget`, or PowerShell when it needs to save a remote file to disk. Reading web content still uses `web_fetch`.
- **Blocks shell downloads**: while IDM can be detected, shell commands that save a download to disk (`curl -o/-O`, `wget`, `curl`/`wget` `> file` redirection, PowerShell `Invoke-WebRequest`/`Invoke-RestMethod -OutFile`, `Start-BitsTransfer -Destination`) are refused before running with a pointer to `idm_download`. Shell tools are recognized by their `command` parameter, not by tool name. When IDM cannot be found they are allowed so the download can still happen another way.
- **Finds IDM automatically**: checks `IDM_PATH`, then the registry value `HKCU\Software\DownloadManager\ExePath`, then common install folders.
- **Defaults to Downloads**: without `path`, files go to `%USERPROFILE%\Downloads`; missing folders are created, and `~` plus `%VARIABLE%` are expanded.
- **No shell**: arguments go directly to `IDMan.exe`; only `http`, `https`, and `ftp` links are accepted; file names cannot contain path separators; credentials in URLs are hidden from results and UI titles.

## Requirements

- Windows 10 or 11
- DSH `0.3.0-rc.5` or a compatible `0.3.x` release (`engines.dsh` is `^0.3.0-rc.5`)
- A working Internet Download Manager installation (IDM 6.x)
- No build step and no runtime npm dependencies

## Install

In DSH, open **Plugins** and choose **Add plugin**, then enter either of these:

- **GitHub repository**: `github:asnekaa/dsh-idm` or `https://github.com/asnekaa/dsh-idm`.
- **Local directory**: the plugin's absolute path, for example `D:\Dev\Repos\dsh-idm`.

You can also ask DSH itself to install it, for example: “install the plugin `github:asnekaa/dsh-idm`”.

You can also install from a terminal with the DSH CLI (for profiles other than the Desktop-managed one):

```bash
dsh plugin --profile <profile> add github:asnekaa/dsh-idm
```

For the Desktop `desktop` profile, add it in the **Plugins** page. After installing, confirm that **dsh-idm** is enabled. The tools appear on the next model step; if the page does not refresh, start a new session or restart DSH.

After installing, the `idm_status` tool can confirm the plugin is ready.

## Usage

With the plugin enabled, DSH's tool list gains `idm_download`, `idm_list`, `idm_progress`, and `idm_status`. When it needs to save a remote file to disk, DSH prefers to call `idm_download`, which hands the link to IDM (when to call it and how your request is understood is up to DSH itself); `idm_list` and `idm_progress` read the task list and one task's progress, and `idm_status` checks whether IDM is available and running. No manual command is needed.

### `idm_download`

| Parameter  | Required | Meaning                                                                                                                                                                       |
| ---------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `url`      | yes      | An `http`, `https`, or `ftp` download link.                                                                                                                                   |
| `path`     | no       | Destination directory. Absolute paths are used directly; relative paths resolve inside the default download directory and cannot escape it with `..`; missing directories are created. Omit to use the default. |
| `filename` | no       | A plain file name without folders. Omit to let IDM choose from the URL or the server response.                                                                                |
| `start`    | no       | Defaults to `true` (start now). Set to `false` to add the link to IDM's queue without starting it (`/a`).                                                                     |

The tool only hands the link to IDM. It **does not wait for the download to finish**; a successful result means the launch request was sent. Check the file on disk to confirm completion.

The `Task ID` in the result is IDM's task id and can be passed to `idm_progress`; if it was not available yet, find it with `idm_list`.

### `idm_list`

| Parameter | Required | Meaning |
| --------- | -------- | ------- |
| `status`  | no       | Only list one status: `downloading`, `queued`, `completed`, `stopped` (paused/cancelled), `failed`; defaults to `all`. |
| `limit`   | no       | Maximum number of tasks to show (1–100), newest first; defaults to 20. |

### `idm_progress`

| Parameter | Required | Meaning |
| --------- | -------- | ------- |
| `id`      | yes      | Numeric task id from the `idm_download` result or from `idm_list`. |

Progress, speed, and size come from the record IDM writes to the registry. IDM updates it periodically, so values may lag one or two seconds behind its window; while IDM is not running they may be the last saved values.

### `idm_status`

Takes no arguments. It reports whether IDM is installed, its version, the `IDMan.exe` path, how it was detected, and whether IDM is running. When IDM is missing, it lists the locations that were checked.

## How it calls IDM

It wraps IDM's official command-line interface:

```text
IDMan.exe /d <url> /p <directory> [/f <filename>] /n [/a]
```

- `/f` is passed only when `filename` is given.
- `/n` is silent mode: IDM does not ask questions, but its download progress window still appears.
- `/a` is appended only for `start: false`, adding the task to the queue without starting it.
- `/q` is not used, so IDM does not exit after finishing.

The task list and progress are read from IDM's download records in the registry under `HKCU\Software\DownloadManager`. The plugin does not pause, resume, cancel, or delete IDM tasks. IDM may not be able to fetch links that require a browser login or cookies; this plugin only passes the URL.

## Verification

Verified locally:

- `npm test`: all 52 tests pass (config, detection, paths, file names, URLs, arguments, launch, status formatting, plugin entry, shell download guard, task list and progress).
- `npm run smoke`: serves a tiny file over a temporary local HTTP address, downloads it through real IDM, and compares the contents.
- On DSH `0.3.0-rc.4` / `0.3.0-rc.5`; live `idm_status`, `idm_download`, `idm_list`, and `idm_progress` calls downloaded a file through IDM, listed tasks, and read progress (Windows, IDM `v6.43b18 Full`).

## Development

```bash
npm test          # unit tests; does not start IDM
npm run check     # syntax checks
npm run smoke     # real IDM run; creates one completed IDM entry and cleans up temp files
```

Layout:

```text
index.js               Host plugin entry (apply + inject)
icon.svg               icon shown by Plugin Manager
lib/idm.js             detection, validation, argument building, IDM launch, status
lib/tools.js           idm_download / idm_status definitions and formatting
lib/guard.js           shell download guard rules (tools/pre-execute)
lib/tasks.js           reads IDM task list and progress
lib/idm-tasks.ps1      PowerShell helper that reads task records from the registry
lib/errors.js          IdmError
scripts/smoke-idm.mjs  real IDM smoke test
test/                  node:test unit tests
locale/                English and Chinese Plugin Manager metadata
```

## Limitations

- Windows only; no tools are registered on other platforms.
- IDM must be installed. Without it, `idm_download` fails and `idm_status` explains what was checked.
- A successful result means the request was handed to IDM, not that the download finished.
- No pause, resume, cancel, or delete of IDM tasks; task list and progress come from the records IDM writes to the registry, may lag slightly, and show the last saved state while IDM is not running.
- Only `http`, `https`, and `ftp` links are accepted.
- The shell download guard is a workflow preference, not a security boundary: it only recognizes common single-literal-URL forms and lets ambiguous commands (scripts, heredocs, substitutions, multiple URLs, URLs held in variables) through, as well as commands with custom headers, cookies, auth, or POST data (idm_download cannot forward those). It also cannot stop `web_fetch` followed by a local file write, or package-manager installs. For PowerShell tools it also handles `$`-variable paths, backtick line continuations, parameter abbreviations such as `-Out`/`-Dest`, the `curl`/`wget` aliases, and `powershell -Command`/`-EncodedCommand` wrappers; combined curl/wget short flags such as `-sSLo` or `-4o`, direct pipelines into `tee`/`Out-File`/`Set-Content`, and redirection after `cat` are also recognized. Output transformed by `gzip`/`jq`/`head` and similar commands is treated as processed output and allowed.

## Disclaimer

This is an unofficial community plugin and is not affiliated with Tonec Inc. or Internet Download Manager. IDM is a trademark of its owner; using this plugin requires your own legitimate IDM installation and license.

## License

[MIT](LICENSE)
