# Hrafnspan Relay

独立的 Rust 中继服务进程，部署在 VPS 或容器主机，与 Cloudflare 上的账号/信令 Worker 分开运行。

## 构建和运行

```sh
cargo build --manifest-path relay/Cargo.toml --release --locked
export HRAFNSPAN_RELAY_TOKEN='替换为至少16字符的随机口令'
./relay/target/release/hrafnspan-relay --listen 0.0.0.0:9802
```

Windows 的产物名为 `hrafnspan-relay.exe`；PowerShell 用 `$env:HRAFNSPAN_RELAY_TOKEN = '...'` 设置口令。
放行 TCP 9802。需要同时提供 STUN 时追加 `--stun-port 3478`，并放行 UDP 3478。
在网页管理台配置中继的真实可达地址与相同口令。默认不开启 STUN。

服务保留 ORLY v1/v2、HMAC 鉴权、短期会话 token、防重放、房间配对、连接数与带宽限制。
旧客户端使用的 Punch 角色通道仍可交换候选消息；服务器不做端口预测、撒包或网卡出口选择。

本目录不依赖桌面仓库，也不依赖 `hrafnspan-punch` / `hrafnspan-common`。
`SOURCE.json` 记录首次拆分来源与文件校验值；本轮尚未发布 Release。

## 独立部署包

server 仓库的 `Package Relay` 工作流手动构建 Linux x64、Linux ARM64 和 Windows x64
部署包，产物保存为 Actions artifact，不自动发布 Release，也不触发 Cloudflare 部署。
Linux 使用 musl 目标，降低对 VPS 系统 glibc 版本的要求；Linux 构建仍待云端验证。

本地已构建二进制后可运行：

```sh
node scripts/package-relay.mjs --binary relay/target/release/hrafnspan-relay.exe --target x86_64-pc-windows-msvc
```

部署包包含二进制、构建信息、许可证和 Linux 服务模板，并提供 SHA-256 校验。
对应源码和锁文件每个版本单独提供一份 `hrafnspan-relay-<版本>-source.zip`，供所有平台共用，
不重复放进部署包。手动打包时加 `--include-source` 生成源码包；工作流只在 Windows 任务生成一次。
部署 Linux 包时，将二进制放到 `/opt/hrafnspan-relay/hrafnspan-relay`，设为可执行；
把 `deploy/relay.env.example` 复制到 `/etc/hrafnspan/relay.env`，填写随机口令并设为 root 可读；
将 `deploy/hrafnspan-relay.service` 安装到 `/etc/systemd/system/`，随后执行：

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now hrafnspan-relay
sudo journalctl -u hrafnspan-relay -f
```

服务模板默认仅提供 TCP 中继。启用 STUN 时，在服务的 `ExecStart` 追加 `--stun-port 3478`，
并放行 UDP 3478。更换口令后重启服务，并同步修改网页管理台中的中继口令。

## 许可

本组件保留 **AGPL-3.0-or-later**，见 `LICENSE` 和 `NOTICE`。
账号、信令与管理台继续采用仓库根目录的 MIT；MIT 不覆盖本目录。
去掉打洞依赖不等于已取得现有代码的 MIT 再授权，详见 `../docs/RELAY-SPLIT-AUDIT.md`。
