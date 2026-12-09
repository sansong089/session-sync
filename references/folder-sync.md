# 文件夹导出与导入设计规格（Folder Bundle Sync）

> 状态：已实施。本文件登记「导出会话到文件夹」与「从文件夹导入会话」的架构定位、目录与 JSON Schema 契约、身份与收敛规则、CLI 交互与安全校验规范。

---

## 1. 架构定位：虚拟介质 Adapter，接入统一同步内核

文件夹不在 `ALL_VARIANTS` / `LOCATOR` / `VARIANTS`（21 个真实宿主登记表）中占第 22 位，而是在引擎层实现为与宿主同构的 **Reader / Writer Adapter（`folderReader` + `folderWriter`）**，直接接入 [import.mjs](../src/import.mjs) 的统一 `plan` / `resolveDecision` / `execute` / `verify` 内核。

```mermaid
flowchart LR
    A["本地宿主 (21 变体)<br/>readers/*"] -->|"planImport / executePlan<br/>目标 Adapter: folderWriter"| B["便携文件夹 Bundle<br/>sessions/*.session.json"]
    B -->|"list / show / status<br/>源 Adapter: folderReader"| C["统一决策内核<br/>dedupeSources / resolveDecision"]
    C -->|"planImport / executePlan<br/>目标 Adapter: writers/*"| D["本地可写宿主 (19 变体)<br/>writers/*"]
    D -.->|"再修改后经统一内核追加/分叉回导"| B
```

### 架构边界

1. **引擎层统一复用（防分叉规则漂移）**：
   - 导出到文件夹同样涉及增量更新（`append`）、较新保护（`target-ahead`）、分叉定位（`forkBranchKey`）、分叉再续写、跨链路收敛（`fork-converged:identical`）、标题单通道同步（`makeTitleSyncer`）、锁内重校验与写后回读校验（`verifyImported`）。
   - `folderReader`（`{ variant: 'folder', list, read }`）与 `folderWriter`（`{ variant: 'folder', canWrite, write, syncTitle }`）直接接入 `planImport` / `executePlan`，与宿主同步共用同一套逻辑，不维护第二套分叉/去重实现。
2. **注册表与契约层面不污染 21 个真实宿主**：
   - `ALL_VARIANTS`（21 家）、`READERS`（21 家）、`WRITERS`（19 家）、`LOCATOR`、`ROOT_ENV_KEYS`、`ACCOUNT_MODEL` 及 `agent-storage.md`（V1–V9 九维度规格）继续只表达真实编码宿主；文件夹无账号体系、无安装目录、不进入 `detect` / `accounts` / `install` / 省略 `--from` 时的默认扫描。
   - 目标为 `'folder'` 时，编排层跳过宿主级门禁（`placementFor` 的 `requires-cwd` 拦截、`writeGate`、`familyDuplicateOf`、`account` 归属），使用目录级锁 `dir:<resolvedDir>`。

---

## 2. CLI 规格

### 2.1 `export` 子命令

```bash
ai-session-import export --to <目录>
  [--from <变体,...|auto>]
  [--since <时间>] [--until <时间>] [--project <子串>] [--limit <N>] [--id <会话ID,...>]
  [--include-subagents] [--include-empty] [--include-degraded] [--include-archived]
  [--markdown]
  [--apply | --dry-run] [--force]
  [--lock-timeout <ms>] [--no-lock] [--data-root <变体>=<目录>,...] [--json]
```

- **默认只读预览（dry-run）**：不传 `--apply` 时不建目录、不写任何文件；传 `--apply` 才落盘。
- **`--to <目录>` 必填**：指定导出目标目录；禁止与已登记宿主的数据根/配置根/非项目桶根（排除等于 `home` 的共享桶根）重合或嵌套，且禁止直接指向用户 `home` 目录。
- **源过滤与去重**：复用 `list` / `status` / `import` 的全部过滤参数、`dedupeSources` 与 `recoverSourceCompaction`；默认跳过 `[archived]` 会话，传 `--include-archived` 时显式包含。
- **`--markdown`**：默认仅生成无损 `.session.json`；显式加 `--markdown` 时同时在同目录生成可读 `<bundleId>.md`。
- **`--force`**：允许强制刷新覆盖已存在的同槽位快照（先备份到 `~/.session-sync/backups/folder/`）。
- **退出码**：`0` 成功（含 dry-run） / `1` 用法或路径错误 / `2` 写入或写后回读校验失败 / `3` `--apply` 但实际写入条数为 0。

### 2.2 `--from-dir <目录>` 与 `--origin <变体,...>`（接入 `list` / `show` / `status` / `import`）

| 命令 | 用法 | 行为 |
| --- | --- | --- |
| `list` | `list --from-dir <目录> [--origin a,b] [--since/--until/--project/--id/--limit] [--include-empty] [--json]` | 列出文件夹中的会话，输出列与 JSON 结构同标准 `list` |
| `show` | `show --from-dir <目录> <bundleId\|sourceId> [--json]` | 以 IR 形式查看文件夹内单条会话 |
| `status` | `status --from-dir <目录> [--into c,d] [--origin a,b] [--since/--until/--project/--id/--limit] [--include-empty] [--json]` | 只读预览导入计划 |
| `import` | `import --from-dir <目录> [--into c,d] [--origin a,b] [--since/--until/--project/--id/--limit] [--cwd/--account/--placement] [--apply\|--dry-run] [--force] [--json]` | 从文件夹导入到本地可写宿主（`--into` 省略仍自动探测当前宿主） |
| `verify`（可选） | `verify --into <变体> <会话ID> --expect-dir <目录>:<bundleId> [--mode create\|fork] [--strict]` | 对照文件夹内快照独立核对已导入会话 |

**互斥与防呆**：
- `--from-dir` 与 `--from` **严格互斥**（同时传入报用法错误并指引改用 `--origin`）。
- 包内按原始变体筛选使用 `--origin <变体,...>`（匹配 `origin.variant`）。
- 当用户误将路径传给 `--from` 时，在未知变体错误中提示：`若要从文件夹导入，请使用 --from-dir <目录>`。

---

## 3. 文件夹布局与 Schema 契约

### 3.1 目录结构

```text
<export-dir>/
├── session-sync-bundle.json          # 清单摘要（advisory index，供人/外部工具浏览）
└── sessions/
    ├── <bundleId>.session.json       # 权威单一事实源（完整 IR + provenance + source 元数据）
    └── <bundleId>.md                 # （可选，--markdown 时生成）可读 Markdown 副本
```

- **零登记表读回**：`session-sync-bundle.json` 仅为摘要索引，读侧不强依赖它。`listFolderSessions` 直接扫描 `<dir>/sessions/*.session.json` 与 `<dir>/*.session.json`（深度 ≤ 2，仅认 `schema === 'session-sync/bundle-session'`），支持用户手动拷贝合并或删减单个会话文件。
- **备份位置**：写前备份统一走 `backupCopy(ctx, 'folder', file)` 落在 `~/.session-sync/backups/folder/`，导出目录内绝不留 `.bak` 文件。

### 3.2 `bundleId` 与文件命名规则

由 `identity.mjs` 的 `mintByFamily('folder', key)` 从 `originKey`（或分叉时的 `originKey + "#fork:" + branchKey`）确定性派生，不随 `title`、`updatedAt`、`cwd` 变更而变化：

- **主会话**：`<safeOriginVariant>--<safeOriginIdPrefix>--<sha256(originKey).slice(0, 8)>`
  - `safeOriginIdPrefix`：仅保留 `[A-Za-z0-9._-]`，其余替换为 `-`，截断至最多 40 字符。
- **分叉会话**：`<safeOriginVariant>--<safeOriginIdPrefix>--fork-<branchKey.slice(0, 8)>`
  - `branchKey` 复用 `forkBranchKey(parentBundleId, at, turn)`。
- **`--id` 解析**：优先精确匹配 `bundleId`；若未命中且在包内能唯一匹配 `source.sessionId` 或 `origin.sessionId`，自动解析到该条目（若同时存在 base 与 fork 引起歧义，则报错并列出候选 `bundleId`）。

### 3.3 `<bundleId>.session.json`（`v: 1`）

```json
{
  "schema": "session-sync/bundle-session",
  "v": 1,
  "bundleId": "codex--01a13f28-22a1-7f20-9adc-062faf6271c9--7f3c91a2",
  "exportedAt": 1790000000000,
  "exportedBy": {
    "tool": "session-sync",
    "version": "0.1.0",
    "platform": "win32"
  },
  "source": {
    "variant": "codex",
    "sessionId": "01a13f28-22a1-7f20-9adc-062faf6271c9",
    "projectName": "demo-app"
  },
  "provenance": {
    "origin": { "variant": "codex", "sessionId": "01a13f28-22a1-7f20-9adc-062faf6271c9" },
    "chain": [
      { "variant": "codex", "sessionId": "01a13f28-22a1-7f20-9adc-062faf6271c9", "at": 1790000000000 }
    ],
    "tool": "session-sync",
    "v": 1
  },
  "fork": null,
  "session": {
    "title": "修复登录 token 刷新 bug",
    "cwd": "D:\\02-mywork\\demo-app",
    "projectName": "demo-app",
    "scope": "project",
    "scopeReason": "project-dir",
    "placed": null,
    "createdAt": 1789900000000,
    "updatedAt": 1789950000000,
    "model": "gpt-5-codex",
    "turns": [],
    "meta": {
      "agent": "build",
      "gitBranch": "main"
    }
  }
}
```

### 3.4 隐私裁剪与项目信息存储规则

1. **剥离账号信息与机内绝对路径**：
   - 导出文件**不写入任何源账号信息**（完全剥离 `session.account` 及 `source.account`），保护隐私并防止跨命名空间污染；导入时仍按既有规则取目标宿主当前登录账号或 `--account`。
   - `session.meta` 剥离机内存储路径及诊断字段（`sourcePath`、`messagesPath`、`historyRoot`、`historyError`），保留可移植元数据（`agent`、`modelRef`、`git`、`hasGit`、`gitBranch`、`additionalDirectories`、`compactions`、`subagent`、`forceMode`、`status`、`provider` 等）。
2. **原始项目信息（四层存储，不按项目分目录）**：
   - **原始路径 `session.cwd`**：原样保存源工作区路径（不以路径建子目录，避免撞 Windows 路径上限、非法字符及迁移后分裂文件）。
   - **显示项目名 `session.projectName`**：导出时从 `listSessions` 摘要带出宿主项目名协议中的名称，保证跨机 `list --from-dir` 展示一致。
   - **分类固化 `session.scope` / `session.scopeReason`**：保存导出机 `classifySource` 判定的 `'project'` 或 `'none'`；跨机导入时由 `classifySource` 的 `reader` 信号层还原，防止因不同电脑/OS 桶路径不同而把非项目会话误建为幽灵项目。
   - **迁移轨迹与仓库字段**：保留已有 `placed`（`{ directory, scope, from }`）与 `meta` 中项目相关字段（`hasGit`/`git`/`gitBranch`/`additionalDirectories`）。
3. **无损 IR 与附件范围**：
   - 完整保存 7 类 IR Item 及 `message.compact: true` 语义位；一期附件仅保留 `{ kind: 'attachment', ref, note, ts }` 引用，不拷贝本地文件。

---

## 4. 身份、增量决策与回导收敛规则

1. **永不成为 `origin`**：文件夹写入时 `provenance.origin` 始终来自 `rootOf(sourceSession)`；文件夹自身不产生原始会话。
2. **规避回导原宿主的 `round-trip-self` 误判**：
   - `folderReader` 产出的 IR 固定设置 `variant: 'folder'`、`id: bundleId`，同时 `origin: bundle.provenance.origin`。
   - 导回原生宿主（如 `codex:C1 → 文件夹 → 另机修改 → 文件夹 → codex`）时，`targetSessionId('codex', folderSession)` 仍返回 `'C1'`，且 `target ('codex') !== sourceSession.variant ('folder')`，因此本地 `codex:C1` 正常进入候选集并准确判定 `append` / `skip` / `fork`（`append` 命中原生目标时走 `appendToNative` 剥离 provenance 保持原生）。
   - 导入其他宿主时，`originKey` 与直连一致，派生同 ID；`chain` 如实追加 `{ variant: 'folder', sessionId: bundleId, at }` 一跳。
3. **增量导出与基座排序**：
   - 同 `originKey` 多源同时导出时，优先将 `String(s.id) === String(targetSessionId(s.variant, s))` 的基座副本排在前面占据主 `bundleId`，分叉副本落入 `fork-<k>`。
   - 对文件夹内 `append`（更新）时，读取既有 `.session.json` 前 `k` 轮已有 `compact: true` / `reasoning` 等富信息与源同步合并，原子替换文件；对 `skip(identical)` / `append` 后通过 `makeTitleSyncer` 的 `json-file` 槽同步 `session.title`。

---

## 5. 并发、安全与验证

1. **并发锁**：`export --apply` 使用 `acquireLock('dir:' + path.resolve(toDir))`，并在锁内重新读取目标文件夹校验后再写入，结束后原子刷新 `session-sync-bundle.json`。
2. **不可信文件夹读取防护**：严格校验 `schema === 'session-sync/bundle-session'`、`v === 1`、`provenanceFromObject` 合法、`turns` 为数组；解析 `bundleId` 与路径时拒绝 `..` 路径穿越；坏文件不中断整批，记录为条目的 `error`。
3. **写后回读校验**：每次写盘后通过 `readFolderSession` 回读并走 `verifyImported` 校验核心指纹、全量指纹与 `compact` 位，校验失败按 `EXIT.WRITE (2)` 报错。
