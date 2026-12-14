# CodePocket

你的全能 AI 随身控制台 — 在手机上远程控制 Claude Code。

微信小程序搜索 **CodePocket** 即可使用。

## 功能

- **远程对话** — 手机上发送消息、查看 Markdown 渲染结果、实时流式输出
- **会话管理** — 查看所有 AI 编程会话，新建/恢复/终止会话
- **多 Agent** — Codex、ZCode、Deva 的会话也能在小程序里统一查看和操作（需要电脑上装有对应客户端；Deva 需先配对，见 [Connector 说明](connector/README.md#可选deva-桌面端)）
- **权限审批** — 一键批准/拒绝 Claude 的工具调用请求
- **YOLO 模式** — 自动批准所有权限请求，无人值守
- **工具箱** — 日历、Todo、GPS 轨迹、快捷指令、AI 识图
- **文件预览** — 在线预览 Claude 生成的代码和文件
- **分享对话** — 一键导出对话记录，生成分享链接
- **Daemon 模式** — 后台常驻运行，开机自启
- **自部署 Relay** — 用户可部署自己的 Relay 服务器，用自己的 AppID 运行小程序、填入地址即可使用
- **传输安全** — 小程序与 CLI 到 Relay 的连接均为 WSS（TLS）；不做应用层端到端加密，介意数据经过第三方可自部署 Relay
- **代理支持** — 设置 `CODEPOCKET_USE_PROXY=1` 后走 `HTTPS_PROXY` / `HTTP_PROXY`，公司网络可用

## 快速开始

### 1. 安装 CLI

```bash
npm i -g @tina_summer/codepocket
```

npm 包已通过 `optionalDependencies` 内置四个平台的 Hub 二进制（macOS arm64/x64、Linux x64、Windows x64），安装时自动选择对应平台，无需额外下载。如需手动更新或修复 Hub，可运行 `codepocket install-hub` 从 GitHub Releases 重新下载。

### 2. 启动

```bash
codepocket
```

首次运行会提示输入 Key（在 CodePocket 小程序中获取），之后只需 `codepocket` 一条命令自动连接 + 启动 Claude Code。

```bash
# 首次带 Key 启动
codepocket --key YOUR_KEY

# 自定义 Relay 地址（指向你自部署的 Relay；地址随 Key 保存，之后只需 codepocket）
codepocket --relay wss://your-domain.com/ws --key YOUR_KEY

# 短命令
cpkt
```

### 4. Daemon 模式

后台常驻运行，关闭终端不中断：

```bash
codepocket start              # 后台启动
codepocket start --key YOUR_KEY  # 带 Key 后台启动
codepocket stop               # 停止
codepocket logs               # 查看日志
codepocket status             # 查看运行状态
```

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
| 对话列表 | 查看、管理所有 AI 会话 |
| 对话详情 | 消息收发、Markdown 渲染、工具调用卡片、权限审批 |
| 工具箱 | 日历、Todo、GPS 轨迹、快捷指令、AI 识图 |
| 地图 | GPS 轨迹回放、标记点、距离/速度统计 |
| 设置 | 连接状态、壁纸、消息样式、问题排查 |
| 配对引导 | 首次配对流程，4 步引导 |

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
  Claude Code
```

Relay 是纯转发中间人，负责路由消息。CLI 和小程序通过 Relay 建立双向通信。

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
