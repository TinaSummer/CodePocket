# CodePocket

把电脑上正在用的 AI 编程助手装进口袋——在微信小程序里接着和 Claude Code、Codex、ZCode、Deva 对话。

微信搜索小程序 **CodePocket**，复制一条命令到电脑终端，一次配对；电脑上不用开任何端口、不用登录、不用手机号。

![CodePocket 能做什么](docs/poster/1-features.png)

## 功能

- **接着聊** — 电脑上开到一半的会话，手机上继续发消息，Markdown / 代码块 / 表格原样渲染，实时流式输出
- **四个 agent 一个入口** — Claude Code、Codex、ZCode、Deva 的会话统一列出、按 agent 一键筛选，点进去就能接着发；电脑上已开着的会话自动出现，也能从手机新建（各 agent 对电脑的要求见[四个 agent 怎么接入](#四个-agent-怎么接入)）
- **发图发文件** — 手机相册、文件直接发给 agent；agent 生成的文件以卡片形式出现，点开就能预览（含 Markdown 渲染）
- **中间过程可折叠** — Read / Edit / Bash 等工具调用默认收成一行「中间过程 · N 步」，点开看每一步
- **权限审批** — Claude 要动文件、跑命令时手机上一键批准或拒绝；也能开 YOLO 无人值守
- **随时中断** — 跑偏了立刻停，电脑上的草稿和已输出内容都保留
- **连接状态一眼看清** — 玩偶变灰就是 Hub 掉了，设置页有三态显示和配对教程入口
- **自部署 Relay** — 仓库自带一键部署脚本，用自己的 AppID 跑一份小程序，数据只经过自己的服务器
- **传输安全** — 小程序与 CLI 到 Relay 的连接均为 WSS（TLS）；不做应用层端到端加密，介意数据经过第三方可自部署 Relay
- **代理支持** — 设置 `CODEPOCKET_USE_PROXY=1` 后走 `HTTPS_PROXY` / `HTTP_PROXY`，公司网络可用

## 快速开始

三分钟，四步。配对只有这一条命令，Key 由小程序生成（不是账号、不是手机号）：

```bash
npm i -g @tina_summer/codepocket && codepocket --key cpk_xxxx
```

| 步骤 | 手机 | 电脑 |
|---|---|---|
| 1 | 微信搜 **CodePocket** → 「开始配对」，生成一条带 Key 的命令，复制 | — |
| 2 | — | 把命令粘到终端运行（自动安装 Connector，需 Node.js 18+） |
| 3 | 等终端连上，自动跳到会话列表 | 显示「微信小程序已连接」 |
| 4 | 点开一个 agent 会话，开聊 | 以后每次：`codepocket start` |

![支持的 agent 与接入步骤](docs/poster/2-agents.png)

> 配对 Key 只存在你自己的两台设备上，服务器不保存；配对一次长期有效，「重新配对」会作废旧 Key。

### 四个 agent 怎么接入

配对一次，Claude Code / Codex / ZCode / Deva 四个助手就在同一个入口里。电脑上已经开着的会话会自动出现在手机列表里，顶部 chips 按 agent 一键筛选；想从手机新建会话，各 agent 对电脑的要求不一样：

| Agent | 电脑要装什么 | 从手机新建会话 | 备注 |
|---|---|---|---|
| **Claude Code** | `claude` 命令 | 直接新建，选目录 | Hub 在电脑上拉起进程，不用开终端；同一目录的会话自动归到一起；工具调用可在手机上审批 |
| **Codex** | `codex` 命令（`npm i -g @openai/codex`） | 直接新建，选目录 | 走 Codex 的 app-server，不用开桌面端；历史读 `~/.codex/sessions`，没装 codex 也能看旧会话（只读）；会话被终端里的 Codex 占用时手机会提示并保留草稿 |
| **ZCode（GLM）** | ZCode 桌面端，并打开它的「远控」 | 让桌面端代建 | 桌面端必须开着；用的是 ZCode 当前激活的工作区，手机选的目录只作参考；回答中还能「排队 / 立即发送 / 引导」 |
| **Deva** | [Deva](https://github.com/sqfcyily/deva) 桌面端 ≥ 0.1.16 | 直接新建，可选角色 | 需多配对一次（见下）；角色列表读自 Deva，目录以角色自己的设置为准 |

Deva 多一步配对（只需一次，链接 10 分钟内有效）：Deva 里「手机」面板 → 右上「+」添加「Deva 手机版」→ 二维码上方选「局域网」→「复制链接」，然后终端运行：

```bash
codepocket deva-pair <粘贴链接>
```

之后 `codepocket` 后台服务自动连接 Deva（打开 Deva 后约一分钟内连上）。没配对时 Deva 会话只读。其他细节和限制见 [Connector 说明](connector/README.md#可选deva-桌面端)。

### 真实页面

![真实页面演示](docs/poster/3-pages.png)

左：会话列表，顶部按 agent 一键筛选，绿点 = 还在跑。中：对话页，发指令 → 看它干活（中间过程可展开）→ 收结果，文件卡点开预览。右：设置，连接状态、配对教程入口、壁纸与消息风格。

### 命令

```bash
codepocket start              # 后台启动，用已保存的 Key 连接
codepocket --key cpk_xxxx     # 首次配对：小程序生成的命令里带这个
codepocket stop               # 停止
codepocket logs               # 查看日志
codepocket status             # 查看运行状态
codepocket deva-pair <链接>    # 配对 Deva 桌面端（只需一次）
codepocket deva-status        # 查看 Deva 配对状态
codepocket deva-unpair        # 解除 Deva 配对
codepocket install-hub        # 从 GitHub Releases 重装 Hub 二进制
cpkt                          # 短命令，等于 codepocket
```

npm 包通过 `optionalDependencies` 内置四个平台的 Hub 二进制（macOS arm64/x64、Linux x64、Windows x64），安装时自动选择对应平台，无需额外下载。

自部署 Relay 的用户在小程序「开始配对」前先填自己的 Relay 地址（设置页），生成的命令会自动带 `--relay wss://your-domain.com/ws`；地址随 Key 保存，之后只需 `codepocket start`。

## 配置

配置文件位于 `~/.codepocket/config.json`，首次运行 `codepocket` 时自动生成。

环境变量：

| 变量 | 说明 |
|---|---|
| `RELAY_WS_URL` | Relay 服务器 WebSocket 地址 |
| `CPKT_HUB_URL` | Hub 服务地址（默认 `http://127.0.0.1:3006`） |
| `CODEPOCKET_USE_PROXY` | 设为 `1` 时连接 Relay / `install-hub` 下载才走代理（默认直连） |
| `CODEPOCKET_NO_MCP` | 设为 `1` 时不向 Claude Code 注册手机工具，并移除之前注册的 `codepocket-phone` |
| `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` | 代理地址（需同时设置 `CODEPOCKET_USE_PROXY=1`） |

### 手机工具

CLI 启动时会执行 `claude mcp add -s user`，把本机的 MCP 服务 `codepocket-phone`（`http://127.0.0.1:<端口>/sse`）注册进 Claude Code。Claude 由此拿到 `phone_calendar_add`、`phone_todo_add`、`phone_clipboard_write` 等工具，每次调用都会先在手机上弹窗确认。注册项保存在 `~/.claude.json`，端口变化时自动更新。

这是用户级注册：这台电脑上所有的 Claude Code 会话都会带上这些工具，不只是通过 CodePocket 启动的。后台服务没在运行时，会话里这个 MCP 服务会连接失败。

不想要的话，在启动 CLI 的终端里设置 `CODEPOCKET_NO_MCP=1`（守护进程会继承这个环境变量）：不再注册，并移除之前注册的 `codepocket-phone`。也可以只移除一次（下次启动 CLI 会重新注册，除非设了该变量）：

```bash
claude mcp remove codepocket-phone -s user
```

## 自部署 Relay

默认情况下小程序连接作者托管的 Relay 服务。如果你希望自己部署一份（数据完全自有），仓库提供了部署脚本。

> 前提：微信小程序只能连接在它后台登记过的域名，所以已发布的 CodePocket 小程序连不到你自部署的 Relay。自部署需要同时用你自己的 AppID（或测试号）运行一份小程序，并把 Relay 域名（需已备案）登记为它的 socket 合法域名，见 [本地开发](#本地开发)。

### 一键部署 (Nginx + systemd)

在你的服务器上：

```bash
git clone https://github.com/TinaSummer/CodePocket.git
cd CodePocket
bash deploy-relay.sh --domain relay.your-domain.com
```

脚本会自动完成：
- 安装 Nginx + Bun + certbot (Let's Encrypt)
- 创建隔离的系统用户 (`codepocket-relay`，无 shell)
- 配置 systemd 服务（沙箱模式）
- 申请 SSL 证书并配置 WSS 反向代理
- 添加 WebSocket / API 限流规则

部署完成后会输出管理员密钥（`RELAY_KEYS`，仅用于 `/admin` API）。客户端连接走另一套流程：

1. 微信小程序 → **设置 → Relay 地址** → 填入 `wss://relay.your-domain.com/ws`
2. 回到小程序首页，会自动向你的 Relay 申请一个新的 user key 并显示完整连接命令
3. 把小程序显示的命令复制到电脑终端运行（命令里的 key 是小程序申请的，**不是**管理员密钥）

```bash
# 示例：key 来自小程序显示的命令，不是 RELAY_KEYS
codepocket --relay wss://relay.your-domain.com/ws --key <小程序显示的Key>
```

### 其他部署方式

- 宝塔面板:参考 [docs/deploy-baota.md](docs/deploy-baota.md)
- Docker / Caddy：[docker-compose.yml](docker-compose.yml) 和 [Caddyfile](Caddyfile) 是早期「Hub + SSE→WS 代理」直连架构的遗留配置，不适用于当前的 Relay 架构，仅供参考

## 项目结构

```
CodePocket/
├── connector/        # npm CLI 包 (@tina_summer/codepocket)
│   ├── bin/          # CLI 入口 (codepocket.js)
│   └── src/          # MCP server、connector 逻辑
├── miniprogram/      # 微信小程序客户端 (已上架，可用测试号本地调试)
├── relay/            # Relay 中继服务器 (Bun + Hono)
├── proxy/            # SSE→WebSocket 代理（旧架构遗留）
├── docs/             # 部署文档 (deploy-baota.md 等)
├── deploy-relay.sh   # Relay 一键部署脚本
├── docker-compose.yml # Docker 部署（旧架构遗留）
└── Caddyfile         # Caddy 反代配置（旧架构遗留）
```

> Hub 二进制 (`cpkt-hub`) 通过 `packages/<platform>/bin/` 平台子包随 npm 一起分发，源码不在仓库内。如需手动重装，运行 `codepocket install-hub` 从 GitHub Releases 下载。

### 小程序页面

| 页面 | 说明 |
|---|---|
| 会话列表 | 全部 agent 的会话，按 agent 筛选，显示运行状态 |
| 对话 | 消息收发、Markdown 渲染、中间过程折叠/展开、文件卡预览、权限审批、中止 |
| 设置 | 连接状态三态、配对教程入口、壁纸、消息风格、问题排查 |
| 配对 | 首次配对流程：生成带 Key 的命令，复制到电脑终端运行；已配对后显示「回到会话」和「重新配对」 |
| 电脑文件 | 浏览电脑上的文件夹，发给 agent 或直接预览 |

## 架构

```
微信小程序 (CodePocket)
      ↕  WSS
  Relay 中继服务器
      ↕  WSS
  codepocket CLI (本地)
      ↕  HTTP/SSE
  Hub (cpkt-hub)
      ↕
  Claude Code · Codex · ZCode · Deva
```

Relay 是纯转发中间人，负责路由消息。CLI 和小程序通过 Relay 建立双向通信。Hub 对四个 agent 的接法不同：Claude Code 和 Codex 由 Hub 直接拉起进程（Codex 走 `codex app-server`）；ZCode、Deva 是让各自的桌面端代为执行，Hub 只做转发。

## 安全

### 传输安全

小程序 ↔ Relay ↔ CLI 两段连接都走 WSS（TLS），链路上的第三方无法窃听或篡改。当前版本**不做应用层端到端加密**：Relay 转发的是明文业务消息，会话内容、文件读取、命令输出对 Relay 运营方可见。

> v2.6.1 起曾内置应用层端到端加密（X25519 + XSalsa20-Poly1305），现已移除——Relay 链路直接依赖 WSS/TLS，不再做应用层加解密与密钥协商。旧版小程序只在 hub 下发 `e2ePubKey` 时才加密，遇到新版 CLI 会自动降级为明文，升级不需要断链。介意数据经过第三方服务器的话，请[自部署 Relay](#自部署-relay)：Relay 无状态，自部署后数据只经过你自己的服务器。

### Relay 侧加固

- `/register` 在托管模式（配置了 `WX_APPID`/`WX_SECRET`）下强制校验微信 `code`，杜绝匿名批量造 Key
- `/share` 上传要求有效 Relay Key，防止匿名 COS 滥用
- `keys.json` 写入权限 `0600`，`DATA_DIR` 权限 `0700`
- 健康检查端点不再暴露连接数/用户数
- WebSocket 限流按 `X-Forwarded-For` / `X-Real-IP` 真实 IP 分桶，避免单 IP 失败拖全用户下水
- 配对错误分类：`hub_offline`（电脑还没连）不计入失败次数，新用户首次不再被误 ban
- 响应只认来源：`rest-response` 等结果只接受请求所路由到的那个 hub 发回，其它已连接的客户端无法伪造

## 本地开发

### 小程序开发

1. 安装 [微信开发者工具](https://developers.weixin.qq.com/miniprogram/dev/devtools/download.html)
2. 导入 `CodePocket/` 目录
3. 复制 `miniprogram/utils/config.js` 为 `miniprogram/utils/config.local.js`，填入你的 Relay 地址
4. AppID 使用 `测试号` 或在 `project.config.json` 中填入你自己的

### CLI 开发

```bash
cd connector
npm install
node bin/codepocket.js --key YOUR_KEY
```

## License

MIT

## 致谢

- [linux.do](https://linux.do) — 感谢社区提供的交流平台与成员们的反馈建议，让这个项目在实际使用场景中不断打磨完善。
