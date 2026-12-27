[README.md](https://github.com/user-attachments/files/36885876/README.md)
# lla
Llama前端
# LocalDeck

本地 LLM 部署控制台 — 一个页面同时管 **llama.cpp server** 和 **Strata**。

零依赖，只要 Node 18+。

## 启动

```bash
node server.js          # → http://127.0.0.1:8790
```

或双击 `start.cmd`（会开一个最小化的命令行窗口并自动打开浏览器）。

端口被占用时：`PORT=9000 node server.js`。

## 它能看什么

| 来源 | 接口 | 内容 |
| --- | --- | --- |
| llama.cpp | `/health` `/props` `/slots` `/metrics` `/v1/models` | 模型路径、上下文、槽位、KV 缓存、生成/prefill 速度、累计 token、构建版本 |
| Strata | `/v1/status` `/v1/telemetry` `/metrics` `/v1/models` | 模型/加载状态、实例、槽位与并发、准入队列、GPU 显存/利用率/温度/功耗、内存、最近请求、活动日志、累计统计 |
| Strata 本机 | `~/.strata/data/state.json`、`native-host.json` | 安装状态、已装模型、下载目录、API Key 是否开启 |
| 主机 | PowerShell / 系统调用 | CPU、内存、显卡、磁盘、相关进程与启动参数 |
| 磁盘 | 扫描 GGUF / GGML | 模型文件位置和大小 |

## 页面

- **总览** — 统计卡 + 运行态 + 硬件 + 槽位 + 趋势曲线 + 最近请求 + 活动日志
- **对话** — 走 `/v1/chat/completions`，流式输出，温度 / top_p / 最大输出 / 系统提示词，逐条显示 token 数与 tok/s
- **模型** — 服务端模型列表 + 本机模型文件 + Strata 本机状态
- **部署明细** — 相关进程及命令行参数（`-m`、`-c`、`-ngl`…）、端点探测表、主机信息、磁盘
- **原始数据** — 所有接口的原始 JSON / 文本，可一键复制

## 连接

- 默认地址 `http://127.0.0.1:8080`（llama.cpp 和 Strata 默认都是这个端口）
- 右上角 **扫描本机** 会自动探测常见端口并识别后端类型
- 启用了 API Key 的话填进「API Key」输入框（只存在浏览器 localStorage）
- 所有请求经 `server.js` 的 `/api/proxy` 转发，绕开浏览器 CORS

## 目录

```
local-deck/
├── server.js        # 静态服务 + /api/proxy + /api/scan + /api/system + /api/strata + /api/models-files
├── start.cmd        # 双击启动
├── package.json
└── public/
    ├── index.html
    ├── app.js
    └── style.css
```
