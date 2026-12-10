# Relay 职责与许可核查

核查日期：2026-12-10。本轮仅本地拆分与验证，未提交、推送或发布。

## 实际边界

| 部分 | 位置 | 是否需要客户端打洞算法 |
| --- | --- | --- |
| ORLY 协议、房间名、HMAC 与短期 token | `relay/src/protocol.rs` | 否 |
| 鉴权、防重放、连接配额、房间配对和限流转发 | `relay/src/server.rs`、`bandwidth.rs` | 否 |
| STUN Binding 响应 | `relay/src/stun_server.rs` | 否，仅返回观测到的地址 |
| Punch 角色消息通道 | `relay/src/server.rs` | 否，仅配对和转发候选消息 |
| 客户端 STUN 查询、出口选择、预测端口和撒包 | 主项目 `client.rs`、`sym_punch.rs`、`hrafnspan-punch` | 是，不迁入 |

主项目旧库原本把上述功能合在 `hrafnspan-relay`。本轮已分模块并通过 feature 分开生产依赖；
旧库默认功能和源码入口暂时保留，避免破坏既有调用及回归测试；
Windows 发布脚本已移除 relay 的构建、复制和安装包校验要求。
本仓库 `relay/` 是可独立构建的服务端源码快照，不含跨仓库路径依赖。
首次快照来源与哈希见 `relay/SOURCE.json`；主项目旧服务端源码仅保留兼容与测试用途，
服务部署包由本仓库独立构建，不再随客户端分发。

## 许可结论

- 主项目根 LICENSE 与 Cargo workspace 均标为 AGPL-3.0-or-later，relay、common、punch 原本继承该许可。
- 主项目 NOTICE 明确记录 `hrafnspan-punch/src/sym.rs` 移植自 EasyTier 的 LGPL-3.0 算法。
  客户端 `sym_punch.rs` 调用该模块；本轮服务端没有复制、链接或依赖它。
- STUN 响应编码来自主项目 `hrafnspan-punch/src/lib.rs` 的响应侧函数，保留其 AGPL 许可；
  原有服务器依赖打洞库的另一个原因是地址脱敏工具，现已改成模块内的小型工具。
- 独立 CLI 直接初始化 tracing，移除桌面日志/崩溃辅助库依赖。
- relay 文件历史显示来源于主项目初始提交，作者标识为 `Hrafnspan Dev`。
  该标识不能证明每段代码的版权归属、雇佣关系或全部贡献者的再授权同意。
- 因此本轮**不将现有源码改标为 MIT**。独立 relay 包明确保留 AGPL；原有 Worker、控制台及脚本继续 MIT。

依赖核查以独立 `relay/Cargo.toml`、锁文件和实际生产依赖图为准。
本轮仅保留本组件自己的 AGPL 标记；已脱离打洞算法，并不代表对现有源码的再授权已经完成。
分发 relay 二进制时需随附本组件 LICENSE、NOTICE，并提供与构建相符的对应源码。

若后续要求 relay 本身也使用 MIT，需要确认所有迁入源码的授权权利并明确授予 MIT，
或以有明确许可来源的独立实现替换相应部分，之后重新核对第三方依赖。

## 验证范围

验证包括旧 relay 的中继/打洞回归测试、独立服务端构建、依赖图检查、
ORLY 鉴权与会话 token 固定向量，以及旧客户端对独立服务器的实际兼容性。
本地验证结果：

- 原库 relay 回归测试通过，包含原有打洞测试；新增 STUN 独立响应测试通过。
- 独立服务端 14 项测试通过：v1/v2 转发、短期 token、错误口令、匿名拒绝、防重放、
  连接配额、Punch 消息通道、IPv4/IPv6 STUN 响应和过期等待位清理。
- agent、viewer、client、mobile 的 Windows 宿主目标编译检查通过；这不是 Android APK 构建验收。
- 被控端 62 项单元测试通过，2 项会操作真实显示器的测试保持忽略。
- 已发布的 Windows 0.1.1 agent/viewer 经独立服务端进行 TLS 串流：静态口令和短期
  会话 token 各完成 1 次会话、收到 10 帧，均无解码错误。使用合成画面，无界面自动化。
- 独立包依赖元数据共 62 个包（包括各平台条目）：除自身 AGPL 外，第三方依赖为
  MIT、Apache-2.0、BSD、Unicode 等许可或其组合；没有桌面内部库或 EasyTier 派生算法。
  快照见 `relay/DEPENDENCIES.json`，CI 通过 `scripts/check-relay-boundary.mjs` 检查边界。
- 独立 Linux/Windows CI 已配置，仅 relay 或其检查脚本变更触发；尚未推送，云端 CI 未运行。
- 已补充手动 `Package Relay` 工作流：Linux x64、Linux ARM64、Windows x64；
  只生成 artifact，不发布 Release。Windows 本地测试包已生成并检查文件和 SHA-256，Linux 仍待云端验证。
- 各版本单独提供一份对应源码与锁文件的归档，平台部署包保留许可证、不重复携带源码；`valuable 0.1.1` 的 crate 未附许可正文，
  已从其 `.cargo_vcs_info.json` 指向的上游提交补齐 MIT 正文及来源记录。
- 后续新提交身份已在两个本地仓库配置为 `tongluosao` 和 GitHub 隐私邮箱；
  未改写历史提交，也未据此改变任何现有代码的许可证。
