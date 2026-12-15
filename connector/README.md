# CodePocket Connector

CodePocket 的本地连接器，让你的手机通过微信小程序远程控制 Claude Code。

## 前提条件

- 电脑已安装 [Claude Code CLI](https://claude.ai)（终端运行 `claude` 验证）
- Node.js 18+

## 安装

```bash
npm i -g @tina_summer/codepocket
```

npm 包已内置 Hub 二进制（macOS / Linux / Windows），无需额外下载。如需手动更新 Hub，可运行 `codepocket install-hub`。

## 使用

### 首次配对

在微信小程序配对页获取你的 Key，然后运行：

```bash
codepocket --key YOUR_KEY
```

命令会自动：
1. 保存 Key 到 `~/.codepocket/config.json`
2. 启动 Hub 并连接 Relay
3. 启动 Claude Code（等同于直接运行 `claude`）

配对成功后小程序自动跳转。使用自部署 Relay 时带上地址，它会随 Key 一起保存：

```bash
codepocket --relay wss://your-domain.com/ws --key YOUR_KEY
```

### 后续使用

```bash
codepocket
```

无需再加 `--key`，自动连接上次配对的 Relay。

### 命令一览

| 命令 | 说明 |
|------|------|
| `codepocket` | 启动 Claude Code + 连接手机 |
| `codepocket --key YOUR_KEY` | 首次配对 |
| `codepocket start` | 后台守护模式（不启动 Claude Code） |
| `codepocket stop` | 停止后台守护进程 |
| `codepocket status` | 查看运行状态 |
| `codepocket logs` | 查看日志 |
| `codepocket deva-pair <链接>` | 配对 Deva 桌面端（见下方「可选：Deva 桌面端」） |
| `codepocket deva-status` / `codepocket deva-unpair` | 查看 / 解除 Deva 配对 |
| `cpkt` | 短命令，等同于 `codepocket` |

## 手机端功能

通过小程序可以：

- **远程对话** — 发消息、查看实时回复和思考过程
- **权限审批** — 一键批准/拒绝 Claude 的工具调用
- **会话管理** — 新建、恢复、中止、归档会话
- **浏览目录** — 选择电脑上的目录启动新会话
- **YOLO 模式** — 全自动审批，无人值守运行
- **手机工具** — GPS、日历、剪贴板、地图等原生能力通过 MCP 暴露给 Claude
- **多 Agent 会话** — Codex、ZCode、Deva 的对话也能在小程序里查看和继续，都能发图片和文件（ZCode 图片单个最大 20 MB；见下方「从小程序发文件」）
- **ZCode 回答时发消息** — ZCode 正在回答时会显示「处理中」和「中止」；这时也能发消息，输入框旁选怎么发：「排队」等当前回答结束再发，「立即发送」中断当前回答马上发（只对这一条生效），「引导」不中断当前回答、作为引导发进去（不能带图片或文件）。排队中的消息标着「排队中」，点一下可以立即发送；「中止」之后留下的排队消息，点一下继续。

## 可选：Deva 桌面端

[Deva](https://github.com/sqfcyily/deva)（开源桌面 Agent，deva.chat）的对话也能在小程序里查看和继续。需要 Deva 0.1.16 及以上。

1. 在 Deva 的「手机」面板点上方「+」，添加「Deva 手机版」（未开启时点「启用」），二维码上方选「局域网」，点「复制链接」。
2. 运行 `codepocket deva-pair <链接>`。链接 10 分钟内有效、只能用一次；配对信息保存在 `~/.codepocket/deva.json`，仅本机可读。
3. 之后 `codepocket` 后台服务会自动连接 Deva（打开 Deva 后约一分钟内连上）。

connector 充当 Deva 的「手机版」设备，走 Deva 官方的端到端加密通道，在本机回环直连。未配对时 Deva 会话只读。

从手机新建 Deva 会话时可以选择角色（角色列表读自 Deva，默认「小码酱」）。会话使用角色自己的工作目录，新建时选的目录仅供参考。

限制：

- Deva 需要保持运行；未运行时仍可查看历史，发送和新建会失败。
- 可以发图片和文件（单个最大 50 MB）；不支持删除会话；多选问题只能选一项；需要输入文字的提问要在电脑上或 Deva 手机版作答。
- Deva 正在回答时不能发带附件的消息，等这一轮结束再发。
- 这条通道是 Deva 的内部接口，Deva 升级后如有不兼容需要跟进调整。

## 从小程序发文件

聊天面板的「文件」从微信聊天记录里选文件（单个最大 50 MB，一条消息最多 9 个），和文字、图片一起发。超过约 0.4 MB 的文件会分成小块上传，输入框上方显示进度。各 agent 收到的方式不同：

| Agent | 文件去了哪里 | agent 怎么拿到 |
| --- | --- | --- |
| Claude Code | hub 的会话上传目录（临时目录） | 消息开头带 `@路径` |
| Deva | Deva 自己的附件上传 | 作为附件随消息发出 |
| ZCode | 图片走 ZCode 的附件上传；其他文件存到 `~/.codepocket/uploads/` | 图片作为附件；文件在消息里写明路径 |
| Codex | `~/.codepocket/uploads/` | 在消息里写明路径 |

`~/.codepocket/uploads/` 里的文件保留 7 天。按路径读取文件的 agent 能不能打开某个格式（比如 Codex 看不看图），取决于它自己。

选文件用的是微信的隐私接口。小程序后台的「设置 → 服务内容声明 → 用户隐私保护指引」里要声明「收集你选中的文件」，否则微信禁用这个接口，点「文件」只会弹出一条说明；补上后约 5 分钟生效。

## 电脑发到手机

聊天面板的「电脑文件」打开一个浏览电脑文件夹的页面，默认停在这个会话的工作目录（没有就是 home）。点文件会从电脑读过来并在手机上打开：

- 图片用微信的图片查看器，长按可以保存。
- Office 和 PDF 用微信的文档查看器。
- 代码、Markdown 等文本在内置的预览页里看。
- zip 等微信打不开的格式，可以转发到微信聊天，再保存或用其他应用打开。

另外，工具卡片上的「预览」对四个 agent 都可用：Claude Code 的 Write / Edit、Deva 的 write_file / edit_file / present_files、以及命令输出里提到的文件路径，都会带这个按钮。agent 读过的图片（`Read` / `read_file`）也带，读代码的卡片不带。

agent 这一轮产出的图片、文档、压缩包，还会以文件卡片的形式出现在回复下面，不用展开「中间过程」，点一下就打开。卡片只给两类文件：工具直接读写的（Write、Edit、读图片、`present_files`），和命令输出里明确说写了的（「saved /x/y.png」这类）。只在输出里被提到的路径不出卡片，代码文件也不出。显示前小程序会先向电脑确认文件还在，已经不存在的不出卡片；点开时才发现文件没了的，卡片当场消失，之后也不再出现。

ZCode 和 Deva 会话里，从手机发过的图片在历史里会重新显示：先是一个文件块，小程序从电脑取回图片后换成缩略图，点开用微信的图片查看器看，之后和本机发的图片一样走 7 天的本地缓存。图片在电脑上已经被清理的，保持文件块。

范围和限制：

- 只能访问 home 目录下、路径里不含以点开头的文件夹或文件（比如 `~/.ssh`、`.env`）。指向 home 之外或隐藏位置的软链接也不会列出。
- 工具卡片的「预览」有一处例外：ZCode 会话自己的目录也算在内（没有打开项目的对话，ZCode 把文件放在 `~/.zcode/workspace/` 下）；目录里以点开头的文件和文件夹照样不行。
- Claude 会话的「预览」和文件卡片，工作目录之外的文件由 connector 代读（home 下、非隐藏，和「电脑文件」同一个范围）；工作目录里的文件照旧由 hub 读。
- 单个文件最大 10 MB。

## 安全

CLI 与小程序之间经由 Relay 的流量走 WSS（TLS）。当前版本**不做应用层端到端加密**：业务消息（会话内容、文件读取、命令输出等）以明文经过 Relay，Relay 运营方可见。介意数据经过第三方服务器的话请自部署 Relay，见根目录 [README](../README.md#自部署-relay)。

> v2.6.1 起曾内置应用层端到端加密（X25519 + XSalsa20-Poly1305），现已移除，设计取舍见 [why-codepocket.md](../why-codepocket.md#传输安全tls-与自部署)。旧版小程序只在 CLI 下发 `e2ePubKey` 时才加密，遇到新版 CLI 会自动降级为明文，升级不需要断链。

## 可选：CC-Switch

[CC-Switch](https://github.com/farion1231/cc-switch) 是管理 Claude Code 多 API 密钥/中转服务商的切换工具，下载地址：[Releases](https://github.com/farion1231/cc-switch/releases/latest)

## 开源

本仓库（Connector）开源在 [github.com/TinaSummer/CodePocket](https://github.com/TinaSummer/CodePocket)。

## License

MIT
