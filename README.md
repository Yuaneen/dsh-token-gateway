<p align="center">
  <img src="docs/banner.svg" alt="dsh-token-gateway — Token Gateway and budget governance for DeepSeek Harness" width="100%">
</p>

<p align="center">
  <strong>把 DSH 的每一次模型调用，收口到一个预算网关。</strong><br>
  <sub>One admission gate · USD + token budgets · cost attribution · alert / block / degrade · in-composer panel</sub>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-22c55e?style=flat-square" alt="License: MIT"></a>
  <a href="package.json"><img src="https://img.shields.io/badge/node-%E2%89%A522.19-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node >= 22.19"></a>
  <a href="package.json"><img src="https://img.shields.io/badge/DSH-0.2.2--rc.1-4f6bed?style=flat-square" alt="DSH 0.2.2-rc.1"></a>
  <a href="#贡献"><img src="https://img.shields.io/badge/PRs-welcome-ec4899?style=flat-square" alt="PRs welcome"></a>
</p>

<p align="center">
  <a href="#效果图">效果图</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#架构图">架构图</a> ·
  <a href="#预算策略">预算策略</a> ·
  <a href="#控制面">控制面</a> ·
  <a href="#计价与归属">计价与归属</a>
</p>

---

DSH 的每一次模型调用都要经过 `llm/stream`：主循环、子代理、会话标题、压缩摘要都算。插件在这个接缝上放一道闸门，先算预算再放行，放行后按 usage 记账，超了就预警、拦截或降级。

账本记在宿主侧，不是浏览器里推算的。子代理、标题、压缩这些没有界面的调用一样在内，刷新页面也不会丢。面板只是这份账本的一个视图。

---

## 效果图

同一块面板，左边按 token 看，右边按金额看。切换只换单位：记账始终按 USD，经汇率换算后按 CNY 展示。

<table>
  <tr>
    <td align="center"><img src="docs/screenshot-card-tokens.png" alt="Token Gateway 面板：token 单位" width="100%"></td>
    <td align="center"><img src="docs/screenshot-card-cny.png" alt="Token Gateway 面板：金额单位" width="100%"></td>
  </tr>
</table>

不想开面板的时候，`/gateway` 也能看：

<p align="center">
  <img src="docs/screenshot-gateway-command.png" alt="/gateway 命令输出" width="100%">
</p>

---

## 快速开始

```bash
dsh plugin --profile web add github:Yuaneen/dsh-token-gateway
```

重启 `dsh web`，在会话里敲 `/gateway` 就能看到当前花费。`--profile` 换成你自己的 profile 名，也就是 `~/.dsh/profiles/` 下的目录名。

修改配置就编辑该 profile 的 `cordis.patch.yml`，`id: token-gateway` 那条的 `config`。插件行是热重载的，保存即生效，不用重启。

面板启动时会从固定路径 `/_dsh-token-gateway/config` 问出挂载点，所以改 `gateway.basePath` 不会让它失联。

验证控制面：

```bash
curl -s http://127.0.0.1:49844/token-gateway/v1/status | jq .data.action
# 新账本是 "allow"，随用量变成 warn / block
```

> [!TIP]
> 要把 `dsh web` 暴露到 LAN 或公网，先设 `gateway.token`。没有 token 时控制面只接受回环地址。

---

## 架构图

```mermaid
flowchart LR
    subgraph SRC["DSH model calls"]
        A["Agent loop"]
        B["Subagent"]
        C["Title / compaction"]
    end

    A --> G["llm/stream<br/>waterfall"]
    B --> G
    C --> G

    G --> D{"budget policy<br/>USD + tokens<br/>session · day · month"}

    D -- "allow / warn" --> P["provider adapter"]
    D -- "block" --> X["blockedStream<br/>BUDGET_BLOCKED"]
    D -- "degrade" --> H["cheaper model<br/>same provider"]

    P --> U["usage chunk"]
    H --> U
    U --> L[("ledger<br/>+ pricing")]
    L --> D
    L --> API["/gateway<br/>HTTP API"]
    API --> UI["composer dock chip"]
```

这里的「网关」指 DSH 模型调用的准入层，不是另起一个 LiteLLM 那样的独立代理进程。对外的 OpenAI 兼容入口还没做，将来会复用同一套预算和账本。

不用 `agent/request` 是因为那个接缝已经标了 deprecated，而且明确不允许改 provider/model，只能改 controls。`llm/stream` 才是既能覆盖全部调用、又能在 `next()` 之前拦住的地方。

---

## 预算策略

预算有两个维度，金额（`budgets`）和 token（`tokenBudgets`），各自都有会话、当日、当月三档 scope。所有 (scope × 维度) 里占比最高的那个决定动作，所以一个维度还有余量，掩盖不了另一个维度已经触顶。

| 条件 | `alert` | `block` | `degrade` |
|---|---|---|---|
| 所有 scope × 维度均低于 `warnRatio` | allow | allow | allow |
| 最高占比 ≥ `warnRatio`，未到 cap | warn | warn | `degradeAt: warn` 且存在映射时降级，否则 warn |
| 任一 scope ≥ cap | warn | block | 有映射就降级，没有就 block |
| 执行 `unblock <scope>` | 记录水位线 | 水位线之前不再 block | 同 block |

### 解锁

`unblock` 不是把计数清零，而是按当前用量打一个水位线：用量继续涨、越过水位线之后会重新拦。它会同时打金额和 token 两个水位线，无论哪一维拦的都能解开。

水位线跟 scope 绑定。`session` 按根会话隔离，`daily` 和 `monthly` 按计费周期隔离，今天解开的 daily 不会抬高明天的上限。升级前遗留的、没有周期维度的水位线会被丢弃，需要时重新执行一次 `unblock`。

### 被拦之后

默认情况下 block 会伪造一个正常结束的流，带 `BUDGET_BLOCKED` 的 error finish，用户能看见原因。

但如果 provider 的 `retryPolicy.mode` 是 `always`，或者 normal 策略把 `BUDGET_BLOCKED` 显式列进了 `retryableCodes`，这样返回就会被当成可重试的失败，同一个 step 无限重试下去。这两种情况下改成抛终止错误。

### 降级

`degradation` 按模型名映射到更便宜的模型：

```yaml
degradation:
  deepseek-v4-pro: deepseek-v4-flash
```

跨 provider 的上下文窗口、工具 schema、视觉能力都可能不同，本版不做。

### 按任务限额

每天跑的定时任务（Schedule）是固定成本，你自己的对话不是。`taskBudgets` 给**每个定时任务**单独一档上限，和全局 `budgets` 同时生效：任务会话的调用必须同时通过任务桶和全部全局 scope，所以既能单独约束任务，也能留一道全局兜底。

```yaml
budgets:
  session: 2
  daily: null          # 对话不设日上限
  monthly: 100
taskBudgets:
  daily: 0.0694444444  # 每个任务每天 0.5 CNY（记账仍是 USD）
  monthly: null
```

归属来自 Schedule 服务，只认「会话被任务钉住」的映射：`session` 和 `new_once` 目标的任务，投递落到固定的那个会话，就算这个任务。任务记录里的 `involvedSessionIds` 不参与判断——它同时包含创建任务的会话，按它算会把你自己的对话记到自动化头上。`new` 目标每次投递新建会话，要等投递落账后才知道会话 id，所以它的第一次运行还计入不了任务桶。

任务桶不提供 `/gateway unblock`：它跟着自己的计费日/月重置，而不是被人为抬水位线。`/gateway tasks` 列出当前每个任务花了多少。

---

## 控制面

### 命令

```text
/gateway                 会话、今日、本月花费和当前策略
/gateway usage           token 分项和按模型归属（Top 10）
/gateway tasks           每个定时任务今天的花费
/gateway unblock session 解除当前水位线之前的 session block
/gateway help
```

### HTTP API

挂在 `gateway.basePath`（默认 `/token-gateway`），只注册一个 prefix 路由：

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/v1/status?session=<id>` | 预算、花费、策略、覆盖水位 |
| `GET` | `/v1/usage?session=<id>` | 花费、token 分项、按模型归属 |
| `GET` | `/v1/stats?session=<id>&hours=24` | 面板用的完整快照，含缓存命中率、两套 ratio、小时序列 |
| `GET` | `/v1/series?hours=24` | 只要滚动小时序列 |
| `POST` | `/v1/unblock` | body `{ scope, sessionId? }` |

### 安全

没配 `gateway.token` 时，只接受回环地址（`127.0.0.1`、`::1`、IPv4-mapped），并且要求 `Host` 也是回环名。这一条挡的是 DNS rebinding：请求能打到 127.0.0.1，不代表它不是外部页面发起的。用自定义主机名就得设 token。

配了 token 之后，除了固定的客户端 bootstrap（只返回 `basePath` 和「要不要 token」），所有请求都要带 `Authorization: Bearer <token>`，比较是 constant-time 的。token 会随请求头从浏览器发到 Host，远程访问请走 HTTPS。

写操作只有 `unblock`，只接受 `application/json`，并拒绝跨站的 `Origin` 和 `Sec-Fetch-Site`。

反代或隧道场景必须设 token：loopback 判断只看直连 socket，不信任 `X-Forwarded-For`。

---

## 计价与归属

DSH 的 `TokenUsage` 四个桶是互斥的：`inputTokens`、`cacheReadTokens`、`cacheWriteTokens`、`outputTokens`，每个桶只计一次价。

内置价格表是 2026-11 的峰时快照（USD / 1M tokens），谷时乘 `offPeakMultiplier`（默认 0.5）。它覆盖 `deepseek-chat`、`deepseek-reasoner`、`deepseek-flash`、`deepseek-v4-flash*`、`deepseek-v4-pro`，其余模型走 `defaultPrice`，默认 `priced: false` 计 0，并在日志里告警一次。上生产前请对照官方价目页用 `pricing.prices` 覆盖。

归属这么算：

- `llm/stream` 的 `usage` 是唯一权威来源
- 带 `sessionId` 的调用记到它所属的根会话，子代理的花费算在发起它的会话头上
- 不带 `sessionId` 的辅助调用（标题、压缩）回退到最近活跃会话，再回退到 `__global__`
- 重试的每次尝试各自计量，provider 也是按次收费的

实测对得上。一次真实调用，89216 cacheRead + 323 input + 707 output，谷时：

```text
(89216 × 0.0056 + 707 × 1.12 + 323 × 0.28) ÷ 1M × 0.5 = $0.000691
```

<details>
<summary>价格覆盖和内置表是怎么合并的</summary>

`pricing.prices` 会按模型叠在内置表上，不是整条替换。只写 `input` 和 `output` 时，`cacheRead` 和 `cacheWrite` 仍用内置值，不会悄悄回退到更贵的 input 价。反过来，给内置表里没有的模型写覆盖时，缺失的 cache 桶才回退到这次覆盖里的 `input`。

</details>

### 持久化

`src/store.js` 把账本序列化成 JSON：进程内 Map → `serialize()` → 原子写（`tmp` + `rename`，权限 0600）。写入有 `persistence.flushMs` 的防抖，插件 dispose 时强制 flush。

启动时 `restore()` 逐桶校验，坏掉的桶忽略，没有小时序列的旧快照也能读。关掉持久化就退化成纯内存，重启归零。小时序列留 8 天，日桶上限 400 天。

---

## 贡献

欢迎 issue 和 PR。提交前跑一遍：

```bash
npm run verify
```

加了配置字段的话，记得同步 `src/config.js` 的校验和 `cordis.patch.yml` 的示例。

---

## License

MIT © 2026 DSH Market contributors
