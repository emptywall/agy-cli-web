# Antigravity CLI Web Console (`agy-web`)

[![Node.js >= 20](https://img.shields.io/badge/Node.js-%3E%3D20-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-0-0a84ff)](#技术栈与架构)
[![License: MIT](https://img.shields.io/badge/License-MIT-30d158)](./LICENSE)

一个**零第三方依赖**的自托管 Web 管理控制台，用于通过浏览器完整控制本地运行的 [Antigravity CLI (`agy`)](https://antigravity.google/)。界面采用 **macOS 毛玻璃（Vibrancy）桌面风格**（默认浅色毛玻璃，支持一键切换深色），在服务端通过 `agy acp`（JSON-RPC over stdio）、SSE 与原生 WebSocket PTY 桥接，实现桌面与移动端随时访问。

---

## 核心特性

- **对话工作台（ACP 实时流式）**
  - 实时流式展示模型回复、思考过程、执行计划与工具调用结果，并自动与本地 Brain Transcript 双向同步。
  - 支持消息排队发送与「打断并发送」、一键 `/compact` 压缩上下文、可点击展开的上下文窗口检查抽屉。
  - 支持多图上传、`@` 引用工作区文件、`/` 斜杠指令自动补全与直接执行（`/usage`、`/credits`、`/agents`、`/skills`、`/hooks`、`/permissions`、`/plugin` 等）。
  - 顶栏快速切换自定义 `--agent`、模型、思考深度（`Low / Medium / High / XHigh / Max`）与执行模式（`Default / Accept edits / Plan / Auto`），支持动态附加额外目录（`--add-dir`）、沙箱模式与热切换「免审权限」。
  - 针对中文等 CJK 输入法做了完整的 IME 合成防误触处理，回车上屏不会误发消息。

- **会话与产物管理**
  - 搜索、恢复、归档、重命名、删除历史会话，在线预览会话关联的 Brain 产物（`implementation_plan.md`、`walkthrough.md` 等）。

- **认证切换与多工作区**
  - 遵循 Antigravity 服务条款的合规认证管理：仅以只读方式读取本机官方 CLI (`agy`) 原生登录态，不拷贝、不覆写 OAuth Token，支持安全切换至用户自己的官方 `GEMINI_API_KEY`（凭证文件 `0600` 权限，API 永不回传明文密钥）。
  - 多工作区管理：可视化目录浏览、快速切换、置顶与 `trustedWorkspaces` 同步。
  - 侧边栏按低频缓存机制按需展示 5 小时 / 周模型配额与 AI Credits 余额。

- **扩展、规则与偏好设置**
  - 可视化管理 MCP 服务器（增删改、启停与 JSON 编辑）、插件列表以及全局/工作区级的 Skills、Rules、Hooks、Workflows 文件。
  - 读写 `settings.json` 与全局 `config.json`。

- **工作区文件与 Git 控制台**
  - 文件树浏览、全文搜索、在线编辑保存、新建目录/文件与删除（内置路径穿越与 `.git` 防护）。
  - 常用 Git 读写操作：查看状态/差异/日志、全部暂存、取消暂存、提交（Commit）、拉取（Pull）、推送（Push）。

- **实时交互终端（WebSocket PTY）**
  - 基于原生 RFC 6455 WebSocket 与 Python `pty` 桥接，可直接在浏览器启动 `agy` 交互式 TUI（用于 `/context`、`/diff`、`/swarm board` 等）或 Bash Shell。

- **系统维护与远程控制**
  - 在线查看 CLI 版本、更新日志、执行 `agy update` / `agy install`，以及管理 `agy remote-control`。

- **安全鉴权与配置持久化**
  - 访问 Token 验证一次后签发 **30 天有效**的无状态 HMAC-SHA256 会话凭证（`HttpOnly; SameSite=Lax` 持久化 Cookie + `localStorage` 签名会话，不存储原始主 Token），支持一键锁屏退出。
  - 兼容 Nginx `auth_basic` 反向代理：应用层 Token 鉴权统一返回结构化 `403`（不发出 `401`），避免清空浏览器缓存的 Basic Auth 凭证导致反复弹窗。
  - 免审权限、沙箱、自定义 Agent、附加目录、模型、思考深度与执行模式均在服务端（`web-prefs.json`）与浏览器端同步持久化，刷新页面、新建会话或重启服务后自动保持。

---

## 技术栈与架构

- **零第三方 npm 依赖**：后端完全使用 Node.js（`>= 20`）内置模块（`http`、`crypto`、`child_process`、`fs`、`zlib` 等），终端 PTY 桥接使用 Python 3 标准库（`pty`、`termios`、`select`）。
- **原生前端**：标准 ES Modules + 原生 CSS 变量与 `backdrop-filter` 毛玻璃材质，无需构建打包，修改 `public/` 下静态文件刷新即生效。

```text
.
├── server.mjs               # HTTP / SSE / WebSocket 服务入口与全部 REST API
├── start.sh                 # 启动 / 停止 / 重启 / 状态查看脚本（自动适配 systemd 用户服务）
├── package.json             # 项目元信息与 npm scripts
├── agy-web.env.example      # 环境变量配置示例
├── agy-web.service          # systemd --user 服务单元示例
├── lib/
│   ├── acp-manager.mjs      # agy acp 子进程生命周期、JSON-RPC、消息队列与权限审批
│   ├── auth.mjs             # Token 加载、30 天 HMAC 签名会话与 Cookie 构造
│   ├── account-manager.mjs  # 合规认证状态读取（只读原生 CLI OAuth / GEMINI_API_KEY 切换）
│   ├── cli-bridge.mjs       # agy CLI 子命令封装（models/agents/quota/mcp/plugin/update 等）
│   ├── storage-manager.mjs  # 会话、配置、工作区文件、Git 与 web-prefs 持久化
│   ├── terminal-manager.mjs # RFC 6455 WebSocket 帧解析与 PTY 进程管理
│   └── pty_bridge.py        # Python 3 PTY 桥接脚本
├── public/
│   ├── index.html           # 单页应用外壳与锁屏解锁层
│   ├── styles.css           # macOS 浅色/深色毛玻璃主题样式
│   ├── app.js               # 启动引导、鉴权、SSE 事件总线与顶栏控制
│   ├── lib/
│   │   ├── store.js         # 全局状态、API 封装、偏好同步与 IME 防误触
│   │   └── markdown.js      # 轻量安全 Markdown 渲染器
│   └── views/               # 8 个功能视图（chat/conversations/accounts/extensions/workspace/terminal/settings/system）
└── tests/
    └── server.test.mjs      # 基于 node:test 的端到端单元测试与集成测试
```

---

## 快速开始

### 前置条件

- Linux / macOS（推荐使用 Linux 服务器）
- **Node.js `>= 20.0.0`**
- **Python 3**（用于实时终端 PTY 桥接）
- 已安装并可运行的 **`agy`（Antigravity CLI）**

### 1. 克隆项目

```bash
git clone https://github.com/emptywall/agy-cli-web.git
cd agy-cli-web
```

### 2. 直接启动

```bash
npm start
# 或指定参数启动
node server.mjs --host 127.0.0.1 --port 3900 --workspace /path/to/your/workspace
```

首次启动会自动生成随机访问密钥并写入：
- `.auth-token`（权限 `0600`）
- `access-url.txt`（包含 Token 与可直接打开的一键访问链接 `http://127.0.0.1:3900/?token=...`）

### 3. 使用管理脚本后台运行

```bash
cp agy-web.env.example agy-web.env
# 按需编辑 agy-web.env 中的 AGY_WORKSPACE / AGY_BIN / PORT

./start.sh start    # 启动服务并打印访问信息
./start.sh status   # 查看运行状态
./start.sh restart  # 重启服务
./start.sh stop     # 停止服务
./start.sh url      # 查看访问链接与 Token
```

---

## 环境变量与启动参数

| 环境变量 | CLI 参数 | 默认值 | 说明 |
|---|---|---|---|
| `HOST` | `--host` | `127.0.0.1` | 监听地址（公网环境建议保持 `127.0.0.1` 并配合 HTTPS 反代） |
| `PORT` | `--port` | `3900` | 监听端口 |
| `AGY_WORKSPACE` | `--workspace` | `/home/ubuntu/antigravity` | 默认工作区目录 |
| `AGY_BIN` | — | `agy` | `agy` 可执行文件路径 |
| `AGY_WEB_TOKEN` | `--token` | 自动生成并保存在 `.auth-token` | 自定义固定访问 Token |
| `AGY_WEB_NO_AUTH` | `--no-auth` | `0`（关闭） | 设为 `1` 可关闭内置 Token 鉴权（仅建议在可信内网或已有外层鉴权时使用） |
| `ANTIGRAVITY_APP_DATA_DIR` | — | `~/.gemini/antigravity-cli` | Antigravity 数据与偏好存储目录 |

---

## 生产部署示例

### 1. 配置 systemd 用户常驻服务

参考仓库中的 [`agy-web.service`](./agy-web.service) 修改路径后安装到用户 systemd：

```bash
mkdir -p ~/.config/systemd/user
cp agy-web.service ~/.config/systemd/user/agy-web.service
systemctl --user daemon-reload
systemctl --user enable --now agy-web.service
```

### 2. Nginx HTTPS 反向代理（可选叠加 `auth_basic`）

```nginx
map $http_upgrade $agy_connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 443 ssl;
    server_name agy.example.com;

    ssl_certificate     /path/to/fullchain.pem;
    ssl_certificate_key /path/to/privkey.pem;

    # 可选：外层基础认证（与 agy-web 内部 Token 鉴权完全兼容，不会冲突弹窗）
    # auth_basic "Antigravity";
    # auth_basic_user_file /etc/nginx/agy.htpasswd;

    location / {
        proxy_pass http://127.0.0.1:3900;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Authorization "";
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $agy_connection_upgrade;
        proxy_buffering off;
    }
}
```

> 说明：`server.mjs` 已为 `/api/events` 设置 `X-Accel-Buffering: no`，并在检测到 `X-Forwarded-Proto: https` 时自动为登录 Cookie 附加 `Secure` 属性。

---

## 安全说明

- 服务默认仅绑定 `127.0.0.1`，不直接暴露在公网端口。
- `.auth-token`、`access-url.txt`、`logs/` 等敏感与运行期文件已在 [`.gitignore`](./.gitignore) 中默认忽略，请勿提交到仓库。
- 工作区文件读写、目录创建与删除接口均经过路径边界校验（`resolveSafeInside`），禁止路径穿越以及删除工作区根目录或 `.git`。
- Git 操作强制设置 `GIT_TERMINAL_PROMPT=0`，防止后台进程阻塞等待交互输入。

---

## 开发与测试

项目使用 Node.js 内置的 `node:test` 运行完整的单元测试与 HTTP / SSE / WebSocket / ACP 集成测试：

```bash
npm test
```

---

## License

[MIT](./LICENSE)
