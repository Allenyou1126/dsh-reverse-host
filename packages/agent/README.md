# @allenyou/dsh-reverse-agent

Foreground connector that lets a DeepSeek Harness instance on another machine use this host as an authenticated
reverse execution host. The agent dials out to a pinned WSS endpoint, authenticates both directions with Ed25519,
and hands the authenticated stream to the official `@deepseek-ai/dsh-exec-host` daemon bundled in `vendor/daemon.js`.
Nothing listens locally, no system service is installed, and configuration is read-only.

## Requirements

- Node.js `^24.22.3 || >=26.13.1` (the range in this package's `engines.node`).
- Network access to the configured `wss://…/reverse-host` endpoint.
- ripgrep (optional): an explicitly configured `ripgrep` must work or startup stops; an automatically discovered one
  is used when present, otherwise a warning is printed and file search is unavailable.

The agent validates both the Node.js version and the first-line banner of `vendor/daemon.js` before connecting.

## Usage

```sh
npx @allenyou/dsh-reverse-agent --config ~/.config/dsh-reverse-agent/config.yaml
```

With no `--config`, the agent reads `$XDG_CONFIG_HOME/dsh-reverse-agent/config.yaml` (falling back to
`$HOME/.config/dsh-reverse-agent/config.yaml`); that file is optional. An explicit `--config` path must exist and is
resolved without needing `HOME`. The agent runs in the foreground; `Ctrl+C` stops the current session gracefully.

Command-line flags override the YAML file, which overrides the defaults:

| Flag | Meaning |
| --- | --- |
| `-c, --config <path>` | Config file; default as above. Relative paths in it resolve against the link/file's parent. |
| `--server <url>` | `wss://…/reverse-host`; required (no default). |
| `--trusted-fingerprint <fp>` | Repeatable; replaces the YAML list. `SHA256:` + 43 unpadded base64 chars of the SHA-256 of the server's Ed25519 SPKI DER key. |
| `--display-name <name>` | Name shown to the server Owner; at most 128 UTF-16 code units, no control/format characters. |
| `--cwd <path>` | Daemon working directory; defaults to `process.cwd()`. |
| `--identity-file <path>` | Explicit Ed25519 identity (read-only). With it, no generated identity and no default state directory. |
| `--state-dir <path>` | Agent-owned state; defaults to `$XDG_STATE_HOME/dsh-reverse-agent` (or `$HOME/.local/state/dsh-reverse-agent`). |
| `--ripgrep <path>` | Explicit ripgrep executable; probed with `--version`, failure stops startup. |
| `--no-reconnect` | Disable automatic reconnection. |
| `--reconnect-initial-delay <ms>` | First reconnect delay, milliseconds (default `1000`). |
| `--reconnect-max-delay <ms>` | Reconnect backoff cap, milliseconds (default `30000`). |
| `--log-level <level>` | `debug`, `info`, `warn` or `error` (default `info`). |

CLI paths are relative to the current working directory; YAML paths are relative to the directory of the config file
as given, so a symlinked config resolves its relative paths against the link's parent.

## Configuration

```yaml
server: wss://harness.example.com/reverse-host
trustedFingerprints:
  # SHA-256 of the server's Ed25519 SPKI DER key (example value)
  - "SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU"
displayName: build-box
cwd: /home/me/project
identityFile: /home/me/.config/dsh-reverse-agent/identity.key
stateDir: /home/me/.local/state/dsh-reverse-agent
ripgrep: /usr/bin/rg
reconnect:
  enabled: true
  initialDelay: 1000
  maxDelay: 30000
logLevel: info
```

- YAML is validated strictly: unknown keys (including inside `reconnect`), wrong types, malformed fingerprints and a
  non-`wss://` server URL are rejected with the file named.
- `server` and at least one `trustedFingerprints` entry are required; the URL must contain no credentials, query or
  fragment and its path must be `/reverse-host`.
- `identityFile`, when present, must be a readable file and is used as-is. Without it, the CLI generates the agent
  identity under `stateDir`.
- `stateDir` defaults to the XDG state location and is created when the CLI generates the identity. It is not needed
  when an explicit identity file is given, but an explicit `stateDir` is still validated.
- `ripgrep` is resolved to an absolute path. An explicit executable that is missing, not executable, or does not
  report a `ripgrep <version>` version stops startup; an auto-discovered one that is missing only warns.

## Security notes

- The agent only talks to an Ed25519 server key pin it was configured with; fingerprints are compared after
  canonical `SHA256:`+unpadded-base64 validation.
- Configuration loading is read-only and never writes the config file. With no `identityFile`, the CLI generates the
  agent identity under `stateDir`.
- No update channel, no remote restart, no shell execution outside the official execution daemon's own sandbox policy.
- The daemon is the unmodified bundle built from `@deepseek-ai/dsh-exec-host` 0.4.1-alpha.1 (execution-host
  protocol 2.0) by the package build; its banner is re-checked at startup so an incompatible artifact is refused.

MIT + NO CLAUDE License (MITNC-1.0) © Allenyou1126
