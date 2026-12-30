# DSH Reverse Host

让只有出站网络的开发机成为 DeepSeek Harness Web 的执行主机。客户端以前台进程运行，主动连接 DSH，无需公网 IP、SSH Server 或额外中继。

| 组件 | 用途 |
| --- | --- |
| [@allenyou/dsh-reverse-host](packages/provider/) | DSH 插件：WSS 接入、设备授权和执行主机注册 |
| [@allenyou/dsh-reverse-agent](packages/agent/) | Node.js CLI：验证服务端，按需运行包内的官方 Daemon |

**仅连接自己有权管理的设备。** 启动 Agent 意味着你允许已固定身份的 DSH 以当前账户执行操作。`cwd` 不是安全边界。请使用单独的低权限账户；若不信任服务端或 TLS 终止代理，请勿连接。

## 1. 准备 DSH Web

面向 DSH `0.4.1-alpha.1`。先确认 profile 已启用官方执行主机功能：在 profile 的 `dsh.profile.bundles` 中启用 `@deepseek-ai/dsh-client-ui-exec-host`，或在缺少这些组件时使用[启动补丁](examples/exec-host.patch.yml)。安装并连接下方 Agent 后，在侧边栏**工作区**头部选择**添加其他机器上的文件夹**，再选择反向执行主机上的目录并启动会话。服务端插件通过 **插件 → 添加插件** 安装 `@allenyou/dsh-reverse-host`。也可以用命令行，以下 `web` 换成实际 profile：

```sh
dsh plugin --profile web add @allenyou/dsh-reverse-host
```

如果新 profile 报 `waiting for service: execHosts`，用仓库中的 [启动补丁](examples/exec-host.patch.yml) 启用官方注册表、执行主机策略和工作区 UI（不启用 SSH 发现）。已启用官方 Execution Host bundle 时不要重复插入这些组件。

```sh
dsh web --patch /absolute/path/to/exec-host.patch.yml --no-open
```

使用 DSH 的 HTTPS 监听器，或让可信反向代理在同一个域名终止 TLS。按 DSH 配置允许该域名，如 `--trusted-host dsh.example.org`。代理要保留 Host、支持 WebSocket Upgrade，空闲超时建议至少 90 秒。两个设备端点是 `/reverse-host/control` 和 `/reverse-host/channel`；如有外层交互式登录，仅这两条精确路径允许设备自行认证。不要放开整个前缀，`/reverse-host/devices` 是需要登录的 Owner 管理接口。对公网入口配置限速。

## 2. 固定服务器身份

打开 **设置 → 反向执行主机**，经可信渠道核对并复制服务器指纹。指纹是 `SHA256:` 加 Ed25519 公钥 SPKI DER 的 SHA-256 标准 Base64（省略末尾 `=`），不是 HTTPS 证书摘要。不要根据失败连接打印的指纹直接修改配置。

在客户端创建 `~/.config/dsh-reverse-agent/config.yaml`：

```yaml
server: wss://dsh.example.org/reverse-host
trustedFingerprints:
  - 'SHA256:替换为核实过的服务器公钥指纹'
displayName: build-box
cwd: /home/me/project
```

只需 `server` 和 `trustedFingerprints`。Node 版本须满足 `^24.22.3 || >=26.13.1`；建议安装 `rg`。运行：

```sh
npm install -g @allenyou/dsh-reverse-agent
dsh-reverse-agent
# 或临时指定配置与工作目录
dsh-reverse-agent -c /etc/dsh-agent.yaml --cwd "$PWD"
```

## 3. 核对设备并连接

首次握手会被拒绝。将 CLI 的完整指纹与待批准记录逐字比对，**不要只看名称**。批准后客户端每 15 秒重试；连接成功后在 DSH 中选择该主机和工作目录。相同密钥只能有一个在线实例。用 Ctrl+C 退出。可通过 `--no-reconnect` 禁止自动重连。

- 忽略删除本次申请；阻止一直生效到解除。待批准记录最多 100 条，保留 7 天。
- 撤销或阻止立即断开设备、注销执行主机。解除阻止后仍需重新申请。网络故障不会重放已发出的执行请求，已发生的文件变更不会回滚。
- DSH 身份与信任记录保存在当前 profile 的 `state/dsh-reverse-host/`。备份时保护私钥；轮换时预先通过可信渠道分发新指纹，过渡后移除旧指纹。删除身份意味着必须重新核对。
- [CLI 配置说明](packages/agent/README.md) · [NixOS 与只读部署](docs/nixos.md) · [发布流程](docs/releasing.md)

## 协议与限制

WSS 提供加密与传输完整性；双方使用随机挑战和 Ed25519 签名证明身份，控制通道和数据通道独立认证。WSS 终止点可读取并修改数据，签名不防恶意代理实时中继。Agent 不监听端口，不下载可执行组件。独立数据连接使用一次性请求和会话绑定，每条连接启动一个随包提供的官方 `0.4.1-alpha.1` Daemon（执行主机协议 2.0）。文件复制和执行可同时运行；具体沙箱、平台和工具支持由官方执行层决定。协议主版本或能力不兼容时手动升级，不自动替换执行组件。

## 本地开发

使用 Node 24.22.3、pnpm 12.22.0、npm 12.2.3、OpenSSL、ripgrep 和 Git。根目录运行：

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm check
pnpm test
pnpm smoke
```

测试仅在回环接口建立临时监听器，不需要 DSH 登录、真实模型或 npm 发布权限。生产构建校验官方 Daemon 固定摘要及 Node 范围，包含第三方许可证。MIT + NO CLAUDE License (MITNC-1.0)。
