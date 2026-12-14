# CodePocket v2.8 推广方案与传播文案

> 基于近期多 Agent（Claude Code / Codex / ZCode）、0-RTT 实时同步与渲染优化、多图压缩发送、手机原生 MCP 工具等更新整理。

---

## 一、发推广前的上线顺序（务必先做，避免流量进来看到旧版）

在正式发帖前，先按顺序把代码、npm、Relay 和小程序正式版对齐，确保新用户体验到的是最新丝滑版本：

1. **整理并提交当前工作区改动**（含多图/横滚修复、ZCode 改名与筛选栏样式、全局手机工具弹窗、Relay 响应来源校验、README/文档更新）。
2. **更新中继服务（Relay）**，让响应来源校验等最新加固上线。
3. **发布新版 CLI 到 npm**：
   ```bash
   bash scripts/publish.sh 2.8.0
   ```
   确认 `npx @tina_summer/codepocket` 拉到的是 `2.8.0`。
4. **上传微信小程序并提交审核发布**，拿到最新**正式版**后再启动外部扩散（朋友圈/体验版可提前小范围种子内测）。

---

## 二、本次版本最能打的 4 个核心卖点

推广时不要只列 changelog，按「痛点 → 效果」讲：

| 卖点 | 用户痛点 | 这次做到了什么 |
|---|---|---|
| **1. 一个小程序掌控三大 AI 编程工具** | 同时用 Claude Code、Codex、ZCode，离开电脑就失联 | 统一会话列表 + 顶部 Agent 筛选栏，手机端直接查看历史、发消息、新建/恢复会话，能力按 Agent 自动适配 |
| **2. 接近终端的丝滑响应** | 远程控制类工具普遍卡顿、刷新慢、切后台就发不出去 | 0-RTT SSE 增量直推 + 局部路径渲染 + Markdown 缓存 + 剔除大体积中间图包（50 条会话从 ~1MB 瘦身至 ~50KB）+ 切后台 3 秒探活自愈与瞬断自动重试 |
| **3. 思考过程实时滚动，结束自动折叠** | 等待回复像盯黑盒，全展开又把聊天拉成两屏、结束跳屏 | 进行中在「处理中 · N 步」下方原地滚动展示最新 3 条思考/工具动态；完成后无缝收起成「中间过程 · N 步」，零跳屏 |
| **4. 手机多图工作流 + 手机原生工具** | 手机截个报错图发不出去、发多图要分批、过一会图就丢 | 一次最多选 9 张、大图自动压缩秒传、原比例展示 + 左右滑预览 + 本地 7 天持久化缓存；Claude 还可通过 MCP 经手机弹窗确认后操作日程/待办/剪贴板 |

> **关于安全的坦诚表达（技术社区非常加分）**：全程走 WSS/TLS 加密传输；为消除手机端纯 JS 加解密卡顿和密钥错配问题，已移除应用层二次 E2E 加密；对数据敏感的个人或团队可 3 分钟一键自部署 Relay（`deploy-relay.sh`），所有流量只过自己的服务器。

---

## 三、推荐配图 / 10 秒录屏素材清单

文字再好不如一张图 + 一段 10 秒录屏，建议准备这 4 份素材：

1. **素材 A（核心首图）：会话列表页截图**
   - 展示顶部 `全部 / ZCode / Claude / Codex` 筛选栏 + 多个不同 Agent 的彩色徽标卡片，一眼看懂「多 Agent 随身控制台」。
2. **素材 B（最抓眼球）：10~15 秒真机录屏（转 GIF）**
   - 手机一次选 2 张报错/UI 截图发送 → 立刻看到「处理中 · N 步」原地滚动思考摘要与工具步骤变绿 → 几秒出结果并自动折叠收起。
3. **素材 C（差异化亮点）：手机工具确认弹窗截图**
   - 展示在微信里让 Claude 帮忙写日程/加待办，手机弹出确认卡片的交互。
4. **素材 D（技术人最爱）：1 张架构/性能对比图**
   - 对比优化前后：全量拉 50 条（~1MB）+ 1s 防抖 + 整数组刷新 → 0-RTT 直推（~1~2KB）+ 路径级局部更新 + 3 秒探活自愈。

---

## 四、各渠道即发即用文案

### 1. 微信朋友圈 / 技术交流群（短平快版）

> 离开电脑也能在微信里顺滑指挥 Claude Code / Codex / ZCode 了 🚀
>
> 最近把开源项目 **CodePocket** 重新打磨了一轮，目标就一个：让手机小程序接近终端的丝滑感：
> - 一个小程序同时管 **Claude Code + Codex + ZCode** 会话
> - 改成 **0-RTT 增量直推 + 局部渲染 + 包体瘦身 20 倍**，切后台回来 3 秒自愈不掉线
> - 回复中**原地滚动最新 3 条思考和工具进度**，出结果自动折叠，不刷屏不跳屏
> - 支持一次选 **9 张图自动压缩上传** + 原比例预览 + 本地留存 7 天
> - 还给 Claude 接了手机 MCP 工具，能经你弹窗确认帮你加日程/待办
>
> 电脑端一行命令跑起来：
> `npx @tina_summer/codepocket`
> 开源可自部署 Relay：[GitHub 链接]（小程序搜「CodePocket」）
> 欢迎在群里提反馈，持续爆改中！

---

### 2. 即刻 / X (Twitter) / 小红书（图文种草版）

**标题备选：**
- 《在地铁上用微信小程序改代码是什么体验？我把 Claude Code / Codex / ZCode 装进了微信》
- 《把 Claude Code 远程小程序从「卡成 PPT」优化到「接近终端丝滑」的实录》
- 《开源！一个微信小程序，同时远程控制 Claude Code、Codex 和 ZCode》

**正文：**

> 经常在电脑上跑着 Claude Code / Codex / ZCode，人离开工位（去吃饭、通勤、躺床上）就不知道任务跑完没有、卡在权限确认了没有。
>
> 所以做了开源工具 **CodePocket**，不用装 App、不用配内网穿透，微信打开小程序就能接着聊、点允许、发截图。
>
> 刚做完一轮大升级：
> 1️⃣ **多 Agent 合一**：Claude Code、Codex、ZCode 全在一个列表里，顶部一键筛选，手机可直接新建和恢复会话
> 2️⃣ **极致丝滑同步**：0-RTT 实时推送 + 局部渲染 + 剔除冗余大包，切微信回来 3 秒自动探活，告别「发送失败」
> 3️⃣ **实时进度不跳屏**：思考摘要和工具调用在「处理中」小窗里原地滚动，回复完毕自动折叠成一行，界面干干净净
> 4️⃣ **顺手的发图体验**：一次最多 9 张、大图自动压缩、原比例显示 + 左右滑预览，本地保留 7 天不丢图
> 5️⃣ **可自部署**：全程 WSS/TLS，介意走公共中继的话提供一键脚本 3 分钟部署自己的 Relay
>
> 上手只要 30 秒：
> 1. 微信打开小程序拿配对 Key
> 2. 电脑终端执行 `npx @tina_summer/codepocket --key 你的Key`
>
> 项目已开源，评论区欢迎提需求或丢 Bug！
> #ClaudeCode #Codex #AI编程 #开源项目 #独立开发 #微信小程序

---

### 3. V2EX / 掘金 / Linux.do / 公众号（深度技术复盘帖大纲）

> **策略**：技术社区对纯广告免疫，但对**「真实排障 + 硬核数据 + 开源可自建」**极度买单。把这次优化写成一篇技术复盘，末尾自然带出项目和上手命令，效果最好。

**建议标题：**
`我做了一个开源微信小程序远程控制 Claude Code / Codex / ZCode，顺便分享怎么把小程序聊天页从 2 秒卡顿压到近乎 0-RTT`

**文章结构：**
1. **背景痛点（3 句话）**：为什么不想折腾 SSH / Tailscale / 第三方 App，而选「本机 CLI + 无状态 Relay + 微信小程序」。
2. **新能力速览（配图 A + 录屏 B）**：多 Agent 统一抽象（`providers.js` + 能力驱动 UI）、多图压缩与本地 7 天缓存、MCP 手机工具二次确认弹窗。
3. **重头戏：把小程序聊天页做到「接近终端丝滑」的 5 个坑（干货核心）**：
   - **坑 1：服务端其实推了消息体，客户端却扔掉再等 1 秒全量拉 50 条** → 改为 0-RTT 直接消费 `message-received` + `messages-consumed` 不触发重载。
   - **坑 2：一次刷新 1MB，93% 是 `tool_result` 里的 base64 截图** → Connector 端 `slimMessage` 剥离图片和长日志，50 条历史从 ~1MB 降到 ~50KB（缩小 ~20 倍）。
   - **坑 3：微信端 `setData({ messages })` 整数组跨线程序列化掉帧** → 路径级 diff `setData`（`messages[i]`）+ Markdown LRU 缓存，整轮对话 0 次整数组刷新。
   - **坑 4：切微信后台回来 TCP 半死，干等心跳超时导致「发送失败」** → 配对门控（未 `paired` 不抢跑业务请求）+ `onShow` 3 秒探活自愈 + 同 `localId` 瞬断自动重试。
   - **坑 5：中间过程全展开再折叠的剧烈跳屏** → 改为「处理中 · N 步」下固定 3 行滚动动态条，完成后原地收起。
4. **安全与取舍（坦诚加分）**：为什么从应用层纯 JS `tweetnacl` 改为直走 WSS/TLS + 鼓励敏感用户一键自部署 Relay。
5. **30 秒体验 + GitHub 仓库**：放 `npx @tina_summer/codepocket` 命令、小程序名、欢迎 PR/Issue。

---

### 4. GitHub Release Notes（v2.8.0 草稿）

```markdown
## What's New in v2.8.0

### Multi-Agent Support (Claude Code / Codex / ZCode)
- Unified session list with compact provider filter chips (`All / ZCode / Claude / Codex`) and agent badges
- Create, view, and continue Claude Code, Codex, and ZCode sessions from WeChat Mini Program
- Capability-driven UI automatically adapts controls per agent

### Ultra-Smooth Realtime Sync & Rendering
- **0-RTT SSE push**: directly consumes incoming `message-received` events and patches only affected indices via path-level `setData`
- **~20x smaller payloads**: strips bulky base64 image payloads from `tool_result` and clips oversized tool outputs on the connector side
- **Rolling live activity ticker**: shows the latest 3 thinking/tool updates in place while generating, then folds cleanly into "中间过程 · N 步" with zero layout jump
- **Rock-solid reconnects**: pairing gate prevents premature 503s, 3s foreground liveness probe heals stale mobile sockets, and transient send failures auto-retry with `localId` deduplication
- **Direct connection by default**: removed app-layer JS E2E overhead (transport remains WSS/TLS); connector connects directly unless `CODEPOCKET_USE_PROXY=1` is set

### Multi-Image & Layout Polish
- Multi-image picker (up to 9 images) with automatic pre-upload compression, native aspect-ratio rendering, swipeable gallery preview, and 7-day local persistence
- Fixed bottom input bar / action panel overlap and horizontal scroll drift on iOS WeChat

### Phone MCP Tools
- Claude can invoke phone tools (calendar, todo, clipboard, notification) with an interactive confirmation modal on any mini-program page
- **The CLI now registers these tools with Claude Code on every start** (`claude mcp add -s user`, entry `codepocket-phone` in `~/.claude.json`). The registration is user-scoped, so every Claude Code session on that machine gets the tools — not only the ones started through CodePocket — and sessions started while the CodePocket daemon is down will report the server as unreachable. Set `CODEPOCKET_NO_MCP=1` to keep it out; that also removes a registration made earlier

### Security & Self-Hosting
- Relay response-source validation prevents cross-client spoofing
- Self-host your own stateless relay in minutes with `deploy-relay.sh`
```

---

## 五、提高转化率的关键建议（别只赚曝光，要让人真用起来）

远程开发工具最容易流失的一步是：**用户在手机刷到帖子 → 打开小程序 → 看到要回电脑敲命令 → 关掉忘记了**。建议在推广和产品里顺手补上这 3 个承接动作：

1. **文案里把电脑命令做成「一眼能看懂的两步」**，强调 `npx` 零全局安装污染、30 秒跑通。
2. **首屏引导文案更顺手**：小程序配对页的「复制命令」按钮旁提示「可直接粘贴发到文件传输助手，回电脑复制运行」，大幅降低手机 → 电脑的切换摩擦。
3. **发布节奏分两波**：
   - **第 1 波（种子反馈）**：先发微信技术群 + 朋友圈 + 即刻，收集前 10~20 个真实用户的环境报错（Windows/macOS/公司代理/Codex/ZCode），快速修一轮；
   - **第 2 波（放大声量）**：打磨完首波反馈后，发 V2EX / Linux.do / 掘金的深度技术复盘长文 + GitHub Release，沉淀 Star 和长期自部署用户。
