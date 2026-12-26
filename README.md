# dsh-idm

让 DeepSeek Harness（DSH）把文件下载交给 Windows 上的 **Internet Download Manager（IDM）**。

[English README](README.en.md)

## 它做什么

- **`idm_download`**：把下载链接交给本机 IDM，可指定保存目录、文件名，以及立即下载还是只加入队列；返回任务 ID，便于后续查进度。
- **`idm_list`**：列出 IDM 里的下载任务（最新在前），显示状态（下载中、排队中、已完成、已停止/取消、失败）、文件名、进度、速度和保存路径；可按状态筛选、限制条数。
- **`idm_progress`**：按任务 ID 查询单个任务的状态、已下载大小、总大小、百分比、当前速度、剩余时间、保存路径、URL 和最近一条错误/提示信息；已完成任务会检查文件是否真的在磁盘上且大小一致。
- **`idm_status`**：检查 IDM 是否安装、版本、`IDMan.exe` 路径和当前是否正在运行。
- **自动优先使用 IDM**：插件启用期间，DSH 会收到工具指引——需要把网络文件保存到磁盘时，优先调用 `idm_download`，不要自己用 `curl`、`wget` 或 PowerShell 下载。只是读取网页内容时仍用 `web_fetch`。
- **拦截 shell 下载**：只要能检测到 IDM，DSH 的 shell 工具里把下载存到磁盘的命令（`curl -o/-O`、`wget`、`curl`/`wget` 的 `> file` 重定向、PowerShell `Invoke-WebRequest`/`Invoke-RestMethod -OutFile`、`Start-BitsTransfer -Destination`）会在执行前被拒绝，并提示改用 `idm_download`。插件按工具参数里的 `command` 字段识别 shell 工具，不绑定具体工具名。找不到 IDM 时不拦截，仍然可以用别的方式下载。
- **自动查找 IDM**：按环境变量 `IDM_PATH` → 注册表 `HKCU\Software\DownloadManager\ExePath` → 常见安装目录的顺序查找。
- **默认保存到下载目录**：不传 `path` 时存到 `%USERPROFILE%\Downloads`；目录不存在会自动创建，支持 `~` 和 `%变量%`。
- **不经过 shell**：参数逐个传给 `IDMan.exe`；只接受 `http` / `https` / `ftp` 链接；文件名不能带路径分隔符；结果和界面标题会隐藏 URL 里的账号密码。

## 要求

- Windows 10 / 11
- DSH `0.3.0-rc.5` 或兼容的 `0.3.x`（`engines.dsh` 为 `^0.3.0-rc.5`）
- 已安装可用的 Internet Download Manager（IDM 6.x）
- 不需要构建，也没有运行时 npm 依赖

## 安装

在 DSH 的 **Plugins** 页面点击 **Add plugin**，输入下面任意一种地址即可：

- **GitHub 仓库**：`github:asnekaa/dsh-idm` 或 `https://github.com/asnekaa/dsh-idm`。
- **本地目录**：插件的绝对路径，例如 `D:\Dev\Repos\dsh-idm`。

也可以直接让 DSH 自己安装，例如对它说“帮我安装插件 `github:asnekaa/dsh-idm`”。

也可以在终端里用 DSH CLI 安装（适用于非 Desktop 自带的 profile）：

```bash
dsh plugin --profile <profile> add github:asnekaa/dsh-idm
```

Desktop 的 `desktop` profile 直接在 **Plugins** 页面添加即可。安装后确认 **dsh-idm** 这一项已启用；工具会在下一个模型步骤出现，如果界面没有刷新，新开一个会话或重启 DSH。

安装后可用 `idm_status` 工具确认是否就绪。

## 使用

插件启用后，DSH 的工具里会多出 `idm_download`、`idm_list`、`idm_progress` 和 `idm_status`。需要把网络文件保存到磁盘时，DSH 会优先调用 `idm_download` 把链接交给 IDM 下载（具体什么时候调用、怎么理解你的要求由 DSH 自己决定）；`idm_list` / `idm_progress` 用来查看任务列表和单个任务的进度，`idm_status` 用于检查 IDM 是否可用及运行状态。用户不需要手动执行命令。

### `idm_download`

| 参数       | 必填 | 说明                                                                                         |
| ---------- | ---- | -------------------------------------------------------------------------------------------- |
| `url`      | 是   | 要下载的 `http` / `https` / `ftp` 链接。                                                     |
| `path`     | 否   | 保存目录。绝对路径直接使用；相对路径相对于默认下载目录且不能用 `..` 跳出；不存在会自动创建。省略时用默认目录。 |
| `filename` | 否   | 纯文件名，不能带文件夹。省略时由 IDM 根据链接或服务器响应决定。                              |
| `start`    | 否   | 默认 `true`，立即开始；设为 `false` 时只把任务加入 IDM 队列（`/a`），不开始下载。            |

工具只负责把链接交给 IDM。**它不会等下载完成**，成功返回只代表启动请求已经发出；要确认文件真的下好了，请检查目标文件。

返回结果里的 `Task ID` 就是 IDM 的任务编号，可以直接传给 `idm_progress`；如果当时还没拿到编号，用 `idm_list` 找。

### `idm_list`

| 参数     | 必填 | 说明                                                                                          |
| -------- | ---- | --------------------------------------------------------------------------------------------- |
| `status` | 否   | 只列出某种状态：`downloading`、`queued`、`completed`、`stopped`（暂停/已取消）、`failed`（失败）；默认 `all`。 |
| `limit`  | 否   | 最多显示多少条（1–100），最新的在前；默认 20。                                                |

### `idm_progress`

| 参数 | 必填 | 说明                                              |
| ---- | ---- | ------------------------------------------------- |
| `id` | 是   | 数字任务 ID，来自 `idm_download` 的返回或 `idm_list`。 |

进度、速度、大小等信息来自 IDM 写入注册表的记录，IDM 会定期更新，所以可能比 IDM 窗口里显示的晚一两秒；IDM 没在运行时读到的可能是上次保存的状态。

### `idm_status`

不接受参数。返回是否安装、版本、`IDMan.exe` 路径、检测来源，以及 IDM 是否正在运行。找不到 IDM 时会列出检查过的位置。

## 它是怎么调用 IDM 的

对 IDM 官方命令行接口的封装：

```text
IDMan.exe /d <url> /p <directory> [/f <filename>] /n [/a]
```

- `/f`：只在指定了 `filename` 时传入。
- `/n`：静默模式，让 IDM 不弹询问框；IDM 自己的下载进度窗口仍会出现。
- `/a`：只在 `start: false` 时追加，把任务放进队列但不开始。
- 不加 `/q`，所以下载完成后 IDM 不会自行退出。

任务列表和进度是从 IDM 保存在注册表 `HKCU\Software\DownloadManager` 下的下载记录里读取的。本插件不会暂停、继续、取消或删除 IDM 里的任务。需要登录态或浏览器 Cookie 的链接，IDM 不一定能直接下载；本插件只传递 URL。

## 验证

本机已验证：

- `npm test`：52 个测试全部通过（配置、检测、路径、文件名、URL、参数、启动、状态格式、入口注册、shell 下载拦截、任务列表与进度）。
- `npm run smoke`：向本机临时 HTTP 地址提供一个小文件，经真实 IDM 下载后比对内容一致。
- 在 DSH `0.3.0-rc.4` / `0.3.0-rc.5` 上，实际调用 `idm_status`、`idm_download`、`idm_list`、`idm_progress`，成功由 IDM 下载并校验文件内容、列出任务并查询任务进度（Windows，IDM `v6.43b18 Full`）。

## 开发

```bash
npm test          # 单元测试，不启动 IDM
npm run check     # 语法检查
npm run smoke     # 真实 IDM 联调；会创建一条 IDM 已完成记录，并清理临时文件
```

目录结构：

```text
index.js               Host 插件入口（apply + inject）
icon.svg               插件管理器显示的图标
lib/idm.js             检测、校验、参数构造、启动 IDM、状态检查
lib/tools.js           idm_download / idm_status 工具定义与输出格式
lib/guard.js           shell 下载拦截规则（tools/pre-execute）
lib/tasks.js           读取 IDM 任务列表与进度
lib/idm-tasks.ps1      读取注册表任务信息的 PowerShell 脚本
lib/errors.js          IdmError
scripts/smoke-idm.mjs  真实 IDM 冒烟测试
test/                  node:test 单元测试
locale/                插件管理器显示的中英文元数据
```

## 限制

- 仅支持 Windows；本插件在非 Windows 平台不注册工具。
- 必须安装 IDM；未安装时 `idm_download` 会报错，`idm_status` 会说明没找到。
- 工具返回的是“已交给 IDM”，不是“下载完成”。
- 不暂停、继续、取消或删除 IDM 任务；任务列表和进度来自 IDM 写入注册表的记录，可能略有延迟，IDM 未运行时是上次保存的状态。
- 目前只接受 `http`、`https`、`ftp` 链接。
- shell 下载拦截只是工作流偏好，不是安全边界：只识别单个字面 URL 的常见写法，脚本文件、heredoc、命令替换、多 URL、URL 放在变量里等有歧义的命令会放行；带自定义请求头、Cookie、认证或 POST 数据的命令也会放行（`idm_download` 无法转发这些语义）；它也拦不住 `web_fetch` 之后自己写文件或包管理器安装。PowerShell 工具还支持 `$` 变量路径、反引号续行、`-Out`/`-Dest` 等参数缩写、`curl`/`wget` 别名和 `powershell -Command`/`-EncodedCommand` 包装；curl/wget 的组合短参数（如 `-sSLo`、`-4o`）、直接管道到 `tee`/`Out-File`/`Set-Content` 或经 `cat` 后重定向落盘也能识别。经过 `gzip`/`jq`/`head` 等命令处理的输出不再算原始下载，会放行。

## 声明

本项目是非官方的社区插件，与 Tonec Inc. / Internet Download Manager 没有关联。IDM 是其权利人的商标；使用本插件需要你自行拥有合法的 IDM 安装和授权。

## 许可证

[MIT](LICENSE)
