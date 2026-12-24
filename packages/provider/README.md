# @allenyou/dsh-reverse-host

让无公网 IP 的设备通过出站 WSS 成为 DSH Web 执行主机。需要 DeepSeek Harness `0.4.0-alpha.1` 的官方 `execHosts` 服务。若默认 profile 没有此服务，参阅[启用步骤及反代要求](https://github.com/Allenyou1126/dsh-reverse-host#1-准备-dsh-web)。

1. 安装此插件并启用 HTTPS 或可信 WSS 反向代理。
2. 在 **设置 → 反向执行主机** 复制服务器指纹。填写目标设备的 [Agent 配置](https://github.com/Allenyou1126/dsh-reverse-host/tree/main/packages/agent)。
3. 启动 `dsh-reverse-agent`，核对 CLI 和待审核列表的完整指纹，确认无误后信任。客户端重试成功后，在 DSH 侧边栏工作区头部的**添加其他机器上的文件夹**中选择这台执行主机和目录，再在创建的工作区中启动会话。

使用低权限账户。信任后 DSH 能在目标设备以 Agent 账户执行操作，名称和工作目录都不是安全边界。撤销或阻止立即结束连接，不撤销已产生的效果。只在你有权管理的设备上使用。
