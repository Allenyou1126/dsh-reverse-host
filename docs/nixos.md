# 只读部署与 NixOS

Agent 不写配置、配置所在目录或安装目录。`-c` 可以是 Nix Store 文件或符号链接。相对配置值按传入的配置文件所在目录解析，不追随链接到 Store。建议在 Nix 配置中使用绝对路径。CLI 可执行文件及其 `vendor/daemon.js` 需保持原包目录布局。

以下是 NixOS 配置片段；假定 `agentPackage` 是已经打包的 CLI，用户 `dev`、工作目录和兼容版本的 Node 已经准备好。项目不提供系统服务安装器或 Nix 模块。

```nix
{ pkgs, agentPackage, ... }:
let
  configFile = (pkgs.formats.yaml {}).generate "reverse-agent.yaml" {
    server = "wss://dsh.example.org/reverse-host";
    trustedFingerprints = [ "SHA256:替换为已核对的指纹" ];
    displayName = "NixOS workstation";
    stateDir = "/var/lib/dsh-reverse-agent";
    ripgrep = "${pkgs.ripgrep}/bin/rg";
    cwd = "/home/dev/project";
  };
in {
  systemd.services.dsh-reverse-agent = {
    wantedBy = [ "multi-user.target" ];
    after = [ "network-online.target" ];
    wants = [ "network-online.target" ];
    serviceConfig = {
      User = "dev";
      ExecStart = "${agentPackage}/bin/dsh-reverse-agent -c ${configFile}";
      StateDirectory = "dsh-reverse-agent";
      StateDirectoryMode = "0700";
      Restart = "on-abnormal";
    };
  };
}
```

如使用 agenix、sops-nix 或 systemd credentials，改为 `identityFile = "/run/secrets/agent-identity";` 并去掉 `stateDir` 及 `StateDirectory*`。提供可读的 Ed25519 PKCS#8 PEM 私钥，不传私钥内容。此时不需要可写的状态目录或 HOME。**私钥不要进入 Git、Nix 表达式或 Nix Store。**

重建系统后应复用原身份，临时根文件系统需单独持久化状态目录或持有外部密钥。CLI 通过当前 Node 的 `process.execPath` 启动官方 Daemon。工作目录不限制访问权限；受限命令依赖执行环境可用的系统沙箱。这里提供的是部署示例，不代表已完成 NixOS 整机测试。
