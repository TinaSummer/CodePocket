# 2.7.0 发版说明（草稿）

## 新功能：多 Agent 支持

一个小程序同时控制 Claude Code、Codex、GLM（ZCode）三类会话。

### Codex（OpenAI）
- 本地发现 `~/.codex` 历史会话，手机可查看完整历史（含工具调用）并发送消息
- 需要安装 codex CLI：`npm i -g @openai/codex`
- 手机创建的会话与终端原生会话互通（originator 对齐 `codex_cli_rs`，电脑 `/resume` 可见）

### GLM（ZCode 桌面端）
- 会话列表 + 完整历史（thinking/text 块渲染）
- 手机发送消息（走 ZCode 官方远控通道，需 ZCode 桌面端在线并开启手机远控）
- 手机新建 GLM 会话
- 首次使用需一次 macOS 钥匙串授权（读取 ZCode 登录凭据），之后全自动

### 基础设施
- `/api/providers` 接口：connector 上报可用 agent 及能力
- 会话列表带 agent 徽标 + 筛选；新建对话框带 agent 选择器
- 能力驱动 UI：无权限的功能自动隐藏（如 GLM 会话隐藏 YOLO 按钮）
- agent 会话恢复（▶）直连常驻会话，无需重开进程

## 修复
- SSE 事件风暴导致微信 service 线程超时（SystemError: timeout）：三层防护（状态变化才通知 + 广播节流 + 页面 debounce）
- 兼容性：新旧 connector / relay / 小程序任意组合均可工作

## 已知边界
- GLM 通道与 ZCode 官方手机远控互斥（同一时间只能一个「手机」在线）
- GLM 会话的停止/审批卡暂未支持
- ZCode 4.0.0+ 协议可能有变化，届时需回归

## 环境要求
- codex 会话：Node ≥ 18 + codex CLI
- GLM 会话：macOS + ZCode 桌面端（3.18.x 已验证）
