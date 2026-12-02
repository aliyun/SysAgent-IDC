# SysAgent-IDC 工作流程说明

本文用通俗的方式解释 SysAgent-IDC（桌面管家与 IDE 扩展）一次体检从“收集信息”到“界面展示、用户操作”的完整流程，包括：

- 信息怎么收集、收集到的数据长什么样；
- 怎么发送到云端 SysOM OpenAPI、怎么从云端取回结果；
- 收到数据后怎么处理、怎么展示；
- 用户交互（重新体检、结束进程、巡检配置等）是怎么实现的。

文中的源码链接均为仓库相对路径，行号以当前代码为准。

---

## 1. 一句话概括与比喻

把 SysAgent-IDC 想象成一家**体检中心**：

| 角色 | 对应组件 | 职责 |
|---|---|---|
| 抽血拍片的护士 | **sysAK**（`sysak idc_inspect`） | 只负责测量，交出一份原始化验单（JSON） |
| 前台调度 | **管家后台**（Electron 主进程 / IDE 扩展宿主，Node） | 排时间、找护士、收化验单、核对、存档 |
| 本院医生 | **本机解析服务**（本机 mock OpenAPI） | 把化验单翻译成“内存 54%、根目录 77.5%”这样的结论 |
| 外院专家会诊 | **云端 SysOM OpenAPI** | 默认不去；配置凭据后把化验单寄过去，等专家报告 |
| 报告和服务窗口 | **界面**（React） | 显示分数和明细，并允许用户处理异常进程 |

## 2. 总体流程图

```mermaid
flowchart TD
    subgraph UI["用户 / 界面（React）"]
        T["触发体检<br/>定时 · 重新体检 · 首次打开"]
        V["界面展示<br/>评分 · 资源卡片 · 体检项 · 云端报告"]
        X["用户交互<br/>结束进程 · 巡检周期 · 启停 · 导出"]
    end
    subgraph NODE["管家后台（Node：idc-controller.cjs）"]
        Q["串行队列<br/>同一时间只跑一次"]
        P["解析结果校验、进程标注、缓存"]
        POLL["轮询云端<br/>每 3 秒，最多 120 秒"]
    end
    subgraph LOCAL["本机 mock OpenAPI（127.0.0.1）"]
        M["/openapi/v1/collections<br/>原始快照 → HealthState"]
    end
    subgraph SYSAK["sysAK 采集器"]
        A["idc_inspect<br/>采集 12 类信息（只读）"]
    end
    subgraph CLOUD["云端 SysOM OpenAPI（仅 pre 模式）"]
        C1["CreateHostInspectionUploadUrl<br/>分配 inspection_id"]
        C2["预签名 PUT 上传 + SubmitHostInspection"]
        C3["GetHostInspection / GetInspectionReport"]
    end

    T --> Q --> A
    A -. "pre：采集前申请" .-> C1
    C1 -. "inspection_id" .-> A
    A -. "pre：采集后上传" .-> C2
    A -- "stdout 原始 JSON" --> Q
    Q -- "POST raw_snapshot" --> M
    M -- "HealthState" --> P
    P --> V
    P -. "request_id 是 32 位 hex" .-> POLL
    POLL -.-> C3
    C3 -. "报告" .-> POLL
    POLL -.-> V
    V --> X
    X -- "IPC" --> Q
```

> 实线：始终发生；虚线：只在 pre 模式（配置了云端凭据）下发生。

## 3. 两个 “OpenAPI” 的区别（最容易混淆）

| | 本机 mock OpenAPI | 云端 SysOM OpenAPI |
|---|---|---|
| 位置 | 本机 `127.0.0.1` 随机端口（[openapi-service.ts:255](../sysagent-idc/openapi-service.ts#L255)） | 阿里云 SysOM 服务 |
| 是否启用 | **始终启用** | 仅 pre 模式 |
| 作用 | 把原始快照解析成界面使用的数据 | 云端分析，返回体检报告 |
| 谁调用 | 管家后台 POST | 上传由 **sysAK** 完成；查询结果由**管家后台**完成 |
| 安全 | 每次启动随机 Bearer token；拒绝浏览器 Origin；不落盘原始数据 | 凭据只从环境变量读取 |

“mock” 指的是**接口格式模仿云端**，处理的数据是**真实采集**的，不是假数据。

**模式判定**（[sysom-client.cjs:39](../sysagent-idc/electron/sysom-client.cjs#L39)）：

- 同时设置了 `SYSOM_POP_ENDPOINT`、`SYSOM_ACCESS_KEY_ID`、`SYSOM_ACCESS_KEY_SECRET` → **pre 模式**；
- 可选：`SYSOM_SECURITY_TOKEN`、`SYSOM_REGION_ID`、`SYSOM_DEVICE_ID`；
- `SYSOM_IDC_UPLOAD=0/false/no/off` 可显式关闭上传；
- 否则为 **mock 模式**（只在本机流转）。

---

## 4. 第一步：触发与采集

### 4.1 三种触发方式

| 方式 | 实现 |
|---|---|
| 定时巡检 | [scheduleInspection](../sysagent-idc/electron/idc-controller.cjs#L346)，默认 5 分钟，可设 1–1440 分钟，保存在 `idc-settings.json` |
| 手动“重新体检” | 首页按钮 → `window.sysomDesktop.healthOperation` → IPC `health:operation`（[main.cjs:167](../sysagent-idc/electron/main.cjs#L167)） |
| 首次打开 | 界面每 1.5 秒读快照，发现还没有缓存时自动发起首采 |

三种触发都进入同一个**串行队列**，同一时间只执行一次采集，不会叠加。

### 4.2 启动 sysAK

1. [resolveSysak](../sysagent-idc/electron/idc-controller.cjs#L46)：优先使用环境变量 `SYSOM_SYSAK_BIN`，否则查找 `/usr/bin/sysak` 等位置；确认 `idc_inspect` 组件存在，并通过规则文件避免 sysAK 联网下载组件。
2. 执行命令（[idc-controller.cjs:87](../sysagent-idc/electron/idc-controller.cjs#L87)）：

   ```bash
   sysak idc_inspect --request-id <随机UUID> -o -
   ```

3. 保护措施：
   - 子进程只获得 7 个 `SYSOM_*` 环境变量，其他环境不传递；
   - Node 侧 45 秒超时：先 SIGTERM，1 秒后对整个进程组 SIGKILL；
   - 输出超过 8 MiB 判为失败；
   - 从 stdout 中取第一个完整 JSON 对象。

### 4.3 sysAK 采集什么

sysAK 只读访问 `/proc`、`/sys`、dmesg、systemd 等，约 24 秒预算内采集 12 段信息：

| 段 | 内容 |
|---|---|
| `cpu` | 整机利用率、负载、核数 |
| `memory` | 总量 / 可用 / 使用率、Slab、Commit、Swap |
| `psi` | CPU、内存、IO 压力 |
| `disk` | 挂载点容量、inode、卡死挂载 |
| `fd` | 文件句柄总量与 Top 进程 |
| `process` | CPU / 内存 Top 进程（以 pid + starttime 标识） |
| `io` | 进程磁盘与 VFS 读写速率 |
| `energy` | RAPL 功率（W） |
| `gpu` | nvidia-smi 信息（没有 GPU 时为 unavailable） |
| `log` | 内核日志异常分类 |
| `network` | TCP 重传、监听队列溢出 |
| `service` | systemd 失败单元 |

---

## 5. 收集到的数据长什么样

以下为精简示例（字段取自测试样例 [tests/fixtures.cjs](../sysagent-idc/tests/fixtures.cjs)，不含真实主机数据）：

```jsonc
{
  "schema_version": "1.1",
  "request_id": "UUID，或云端分配的 32 位 inspection_id",
  "collector": { "name": "sysak", "command": "idc_inspect", "version": "1.0.0" },
  "host": { "hostname": "fixture-host", "arch": "x86_64", "cpu_count": 8 },
  "collection": {
    "profile": "inspection",
    "status": "ok",                       // 整体状态
    "duration_ms": 1000, "sample_window_ms": 1000, "budget_ms": 24000,
    "sections": {                         // 每段的状态摘要
      "cpu": { "status": "ok" },
      "gpu": { "status": "unavailable", "reason": "no_nvidia_smi" }
    },
    "coverage": { "requested": 12, "completed": 11, "failed": 1 }
  },
  "sections": {
    "cpu":     { "status": "ok", "cpu_count": 8, "total": { "usage_pct": 40.4 }, "load": { "1m": 9.13 } },
    "memory":  { "status": "ok", "total_kb": 15464756, "available_kb": 7148964, "usage_pct": 53.8 },
    "disk":    { "status": "ok", "mounts": [{ "target": "/", "used_pct": 77.5, "inodes_used_pct": 9.8 }] },
    "fd":      { "status": "ok", "allocated": 15520, "max": 1048576,
                 "top_procs": [{ "pid": 101, "comm": "fixture-process", "fd_count": 128 }] },
    "process": { "status": "ok", "sample_window_ms": 1000,
                 "top_cpu": [{ "pid": 101, "starttime": 1000, "comm": "fixture-process", "cpu_pct_node": 12 }] },
    "energy":  { "status": "ok", "zones": [{ "label": "package-0", "watts": 13.5 }], "total_watts": 13.5 },
    "psi": {}, "io": {}, "gpu": {}, "log": {}, "network": {}, "service": {}
  },
  "limits": { "max_processes": 16384, "top_n": 50, "max_json_bytes": 8388608 },
  "capabilities": { "read_only": true, "supported_profiles": ["inspection"] }
}
```

要点：

- 每段都有 `status`：`ok` / `partial` / `timeout` / `error` / `unavailable` / `permission_denied` / `skipped`；
- 单段失败不影响其他段，界面把它显示为“未知 / 尚无定论”；
- 只有整体 `collection.status` 为 `failed` 时，本次结果作废、不上传；
- 进程用 **pid + starttime** 共同标识，防止 PID 复用导致结束错误进程。

---

## 6. 第二步：发送到云端（仅 pre 模式）

上传由 **sysAK（Python）自己完成**，管家界面不经手原始数据：

```mermaid
sequenceDiagram
    autonumber
    participant N as 管家后台
    participant S as sysAK idc_inspect
    participant C as 云端 SysOM OpenAPI
    N->>S: sysak idc_inspect --request-id UUID -o -
    S->>C: CreateHostInspectionUploadUrl
    C-->>S: 上传地址 + 32 位 inspection_id
    Note over S: 用 inspection_id 替换 request_id
    S->>S: 采集 12 段信息
    alt 整体不是 failed
        S->>C: 预签名 PUT 上传原始 JSON
        S->>C: SubmitHostInspection
    end
    S-->>N: stdout 输出原始 JSON（含 request_id）
    Note over N: request_id 是 32 位 hex → 开始轮询<br/>仍是 UUID → 记为 UploadFailed，不轮询
```

管家后台通过 `request_id` 的格式判断是否拿到了云端编号（[idc-controller.cjs:13](../sysagent-idc/electron/idc-controller.cjs#L13)）。

> 注意：拿到 `inspection_id` 之后如果上传本身失败，管家仍会轮询，最终表现为云端超时或失败。界面上 `uploaded: true` 表示“已拿到云端编号”，不等于“上传成功”。

---

## 7. 第三步：从云端取回结果

由 [startCloudPoll](../sysagent-idc/electron/idc-controller.cjs#L386) 使用阿里云 SysOM SDK 完成：

```mermaid
sequenceDiagram
    autonumber
    participant N as 管家后台
    participant C as 云端 SysOM OpenAPI
    participant U as 界面
    loop 每 3 秒，最多 120 秒（5xx 自动退避）
        N->>C: GetHostInspection(inspection_id)
        C-->>N: { status, phase, progress, reportId }
    end
    alt 终态且有 reportId
        N->>C: GetInspectionReport(reportId)
        C-->>N: 完整报告
    end
    U->>N: 每 5 秒 collector:status
    N-->>U: cloud_inspection（任务状态 + 报告）
```

- 轮询：[pollHostInspection](../sysagent-idc/electron/sysom-client.cjs#L128)；取报告：[getInspectionReport](../sysagent-idc/electron/sysom-client.cjs#L115)；
- 终态：`completed` / `partial_completed` / `failed` / `expired` / `cancelled`；
- 每次新体检都会让旧轮询作废，旧结果不会覆盖新结果；
- 云端出错只影响“云端结论”区域，本地数据照常显示。

**云端报告结构**（类型定义见 [src/idc-client.ts](../sysagent-idc/src/idc-client.ts)）：

```jsonc
{
  "reportVersion": "...",
  "reportId": "...",
  "name": "...",
  "status": "...",
  "scope": "...",
  "summary": {
    "overallLevel": "Warning",
    "totalItems": 20, "abnormalItems": 2,
    "totalInstances": 1, "abnormalInstances": 1
  },
  "itemSummaries": [
    { "itemName": "根目录使用率", "level": "Warning", "reason": "...",
      "affectedInstances": 1, "maxValue": 91, "unit": "%" }
  ],
  "instanceResults": []
}
```

等级由轻到重：`Normal` / `Suggestion` / `Warning` / `Error` / `Critical`（展示见 [src/CloudReport.tsx](../sysagent-idc/src/CloudReport.tsx)）。

---

## 8. 第四步：收到数据后怎么处理

无论哪种模式，原始快照都会经过本机处理流水线：

```mermaid
flowchart LR
    R["原始快照<br/>raw_snapshot"] --> M["POST 本机<br/>/openapi/v1/collections"]
    M --> PC["parseCollectedState<br/>翻译成 HealthState"]
    PC --> VS["validState<br/>严格校验"]
    VS -- 不合格 --> OLD["丢弃，保留上一份缓存"]
    VS -- 合格 --> AP["annotateProcesses<br/>sysAK check 标记可结束进程"]
    AP --> CA["cached 快照<br/>last_task 记录"]
    CA --> UI["界面读取"]
```

1. **送去解析**：后台 POST 到本机 [`/openapi/v1/collections`](../sysagent-idc/electron/idc-controller.cjs#L468)，请求体为 `{ schema_version, request_id, device_id, operation, parameters, raw_snapshot }`；同一 `request_id` 幂等。
2. **翻译**：[parseCollectedState](../sysagent-idc/collected-state.ts#L456) 生成 HealthState，包括：
   - 各资源使用率；
   - Top 进程排行；
   - 体检项及结论；
   - 进程 CPU 功率估算 = CPU 组件功率 × 进程 CPU 占比 / 整机 CPU 占比（采样窗口一致时才估算，其余部分记为“未归因”；没有 GPU 时不计算 GPU）。
3. **校验**：[validState](../sysagent-idc/electron/idc-controller.cjs#L164) 检查结构；不合格则丢弃并保留旧缓存。
4. **合并本地操作记录**：例如刚结束了哪些进程。
5. **进程标注**：[annotateProcesses](../sysagent-idc/electron/idc-controller.cjs#L414) 让 sysAK 逐个检查 Top 进程身份和权限，标记 `cleanable`（可结束）。
6. **存档**：写入内存缓存 `cached`，记录 `last_task`（是否上传、`inspection_id`、采集状态、原始字节数），保留最近 100 条历史。

管家对外暴露的状态（`collector:status`）包括：`mode`、`phase`（idle / collecting / submitting / error / disabled）、`last_task`、`inspection_interval_minutes`、`next_inspection_at`、`error`、`collection`、`cloud_inspection` 等。

---

## 9. 第五步：怎么展示

### 9.1 界面与后台的连接

```mermaid
flowchart LR
    subgraph Desktop["桌面版"]
        R1["React 页面"] -- "window.sysomDesktop.xxx()" --> PL["preload.cjs<br/>白名单方法"]
        PL -- "IPC" --> MA["main.cjs<br/>校验可信窗口"]
        MA --> IC1["idc-controller.cjs"]
    end
    subgraph IDE["IDE 扩展"]
        R2["同一套 React 页面<br/>（Webview）"] -- "ide-shim 模拟 sysomDesktop<br/>postMessage RPC" --> EX["extension.ts"]
        EX --> IC2["idc-controller.cjs<br/>（独立实例）"]
    end
```

- [preload.cjs:9](../sysagent-idc/electron/preload.cjs#L9) 只暴露白名单方法：`healthSnapshot`、`healthOperation`、`prepareProcessCleanup`、`executeProcessCleanup`、`collectorStatus`、`setCollectorEnabled`、`setInspectionInterval`、窗口与悬浮窗方法等；
- 浏览器开发模式下，[src/idc-client.ts](../sysagent-idc/src/idc-client.ts) 改用 `fetch /api/idc`（Vite 中间件 [demo-api.ts](../sysagent-idc/demo-api.ts)）。

### 9.2 刷新频率

| 内容 | 频率 | 说明 |
|---|---|---|
| 快照 | 1.5 秒 | 只读缓存，不触发采集 |
| 采集与云端状态 | 5 秒 | `collector:status` |
| Agent 诊断 | 不轮询 | 缓存 60 秒 |

### 9.3 首页内容（[src/HealthGuardPage.tsx](../sysagent-idc/src/HealthGuardPage.tsx)）

- **评分环**：[calculateScore](../sysagent-idc/src/health-data.ts#L462)

  ```
  分数 = 20 + (80 − x × 80 / n) − y × 20 / m
  n = 重要项数（根目录、内存、FD）  x = 超过 90% 的重要项数
  m = 其他项数                      y = 其他异常项数
  ```

  颜色分档：<60 / 60–80 / 80–90 / 90–100；未检查项不算正常，单独标为“尚无定论”。
- **系统资源卡片**：CPU、能耗、内存、磁盘；点“详情”查看进程排行，支持名称 / PID 搜索和“全部程序 / 只看 Agent”筛选。
- **体检项目**：异常 / 正常 / 尚无定论三组。
- **云端结论**：有云端报告时显示总体等级和逐项原因。
- **Agent 概览**：数据来自 Qoder Hook 插件在本机记录的事件，以及 AgentSight 的本机只读接口。

应用共有六个页面（体检首页、设备管理、GPU 诊断、Agent 管家、研发运维、日志分析），无 GPU 时 GPU 相关内容自动隐藏。

---

## 10. 用户交互的实现

### 10.1 结束进程：两步确认

```mermaid
sequenceDiagram
    autonumber
    actor U as 用户
    participant P as 界面
    participant N as 管家后台
    participant S as sysAK
    U->>P: 勾选 1–10 个进程，点“清理所选进程”
    P->>N: prepareProcessCleanup { resource, ids, revision }
    N->>N: 校验快照版本 revision、cleanable 标记
    N->>S: process-action check（再次核对身份与权限）
    S-->>N: eligible
    N-->>P: 一次性 token（64 位 hex，60 秒有效）+ 进程列表
    P->>U: 弹窗确认（会中断任务，不删除文件）
    U->>P: 确认
    P->>N: executeProcessCleanup { token }
    N->>N: 立即作废 token，禁用同身份行
    N->>S: process-action terminate（SIGTERM）
    S-->>N: 逐个结果 signalled / 其他
    N-->>P: 结果
    P->>N: 自动刷新快照
```

- 前端：[prepareCleanup](../sysagent-idc/src/HealthGuardPage.tsx#L423)、[confirmCleanup](../sysagent-idc/src/HealthGuardPage.tsx#L442)；
- `execute` 只传 token，不传 PID，界面无法伪造目标；token 过期、已使用或快照已更新都会被拒绝；
- 结果不确定时提示“请先刷新核对，不要重复提交”；
- 系统重要进程和管家自身进程受保护，不可结束；发送 SIGTERM 不代表进程已经退出。

### 10.2 其他交互

| 操作 | 行为 |
|---|---|
| 重新体检 | 进入串行队列，执行一次完整采集 |
| 巡检周期 | 预设 1 / 5 / 15 / 30 / 60 / 360 / 720 / 1440 分钟，原子写入设置文件，立即生效 |
| 暂停 / 恢复采集 | 暂停时中止正在进行的采集、Agent 诊断和云端轮询 |
| 导出报告 | 本地生成文件下载 |
| 最小化 / 关闭 | 收起为悬浮小管家窗口（置顶透明窗口，不是托盘） |

---

## 11. 出错时会怎样

| 情况 | 结果 |
|---|---|
| 找不到 sysak 或缺少组件 | `SYSAK_NOT_FOUND` / `COMPONENT_MISSING` |
| 采集超时 / 输出过大 / 被取消 | 结束进程组，保留旧缓存 |
| 整体 `failed` | `COLLECTION_FAILED`，不上传、不更新 |
| 部分段失败（`partial`） | 照常展示，失败段显示为未知 |
| 解析结果不合格 | `INVALID_COLLECTION`，保留旧缓存 |
| 本机解析服务不可用 | `OPENAPI_UNAVAILABLE`，保留旧缓存 |
| 申请上传凭证失败 | `UploadFailed`，不轮询 |
| 云端轮询失败 / 超时 / 取报告失败 | 只在云端区域报错，本地正常 |

---

## 12. 相关的本机能力

- **本机查询 API**（[electron/local-query-api.cjs](../sysagent-idc/electron/local-query-api.cjs)，详见 [LOCAL-HTTP-API.md](LOCAL-HTTP-API.md)）：只读、只监听 127.0.0.1、需要 token；发现文件保存在权限为 0700 的私有目录中（文件 0600）；只返回缓存，不触发采集。
- **Agent Hook**：Qoder 插件 Hook 把事件写到本机 `~/.local/state/sysagent/agent-hooks/`；出错不影响 Agent 运行；会话开始时读取本机查询 API 的摘要。
- **AgentSight**：单独构建和安装，管家只调用其本机只读接口。

## 13. 尚未核实的部分

- sysAK 的云端上传实现（`cloud/upload.py`）和各采集段源码不在本仓库，第 6 节依据调用方代码和 [SYSAGENT-IDC-OPENAPI-DETAILED-DESIGN.md](SYSAGENT-IDC-OPENAPI-DETAILED-DESIGN.md) 整理；
- 未找到生成 GPU AI 诊断的代码，该项可能始终显示“未运行”。
