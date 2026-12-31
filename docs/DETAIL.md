# 小鲸鱼四层记忆 V2.0.2 · DSH 宿主插件（按工作区自动初始化）

启用本插件后，每个 DSH 工作区各自有一份 `memory-framework/`，彼此隔离；插件内置模板，新建工作区自动完成搭建。

## 初始化
- 新工作区：`workspaceController.follow()` 在 baseline 之后到达的 `upsert` 帧中首次出现的 workspaceId（或同一 workspaceId 的主目录改变）即视为新工作区，立即在其主目录初始化：复制 `template/`（README、roles、scripts、data 骨架、空 `diaries.jsonl`、`eval25.json`）→ 缺少 `state/mind_graph.json` 时执行 `memory.py --state-dir state init`。
- 已有工作区：baseline 只登记不初始化；它们首次被会话使用（pre-step 或工具调用）时懒初始化。
- 安全：模板复制只写入目标中不存在的文件，不覆盖任何已有文件；若目标 `memory-framework/` 已存在但缺少 `scripts/memory.py`，只记 warn、保持原样，不覆盖。`autoInit=false` 时完全不做初始化。

## 每轮注入
- `agent/pre-step`（每轮第 1 步）：按会话归属的工作区（`workspaceRegistry.resolveBySession` → `environments.mainDirectory`，或按 cwd 匹配）定位 `<工作区>/<folderName>`。
- 查询 = 最后一条 `source.kind === 'user'` 的用户消息文本；调用 `python scripts/memory.py --state-dir state render --top <top> --max-chars <maxChars> -- <这条消息>`。
- 把 `roles/card.md`（L0）与 render 的 `【你想到的旧事】` 作为一条 `plugin:dsh-memory-framework` 消息附在决策消息末尾；render 无命中时只注入角色卡；两者都没有则不改动。
- 命中数记录在该工作区 `state/inject-log.jsonl`。任何异常只记 warn。

## 工具 `memory_v202`
- `recall`（query）只读召回，并按算法强化直接命中；
- `remember`（text ≤200 字、level normal/important、tags 逗号分隔）以 source=self 写入，每工作区每天最多 8 条；core 只能人工写入；
- `diary`（content ≤300 字，mood/decision/basis/hesitation 可选）追加到该工作区 `data/diaries.jsonl`，每天最多 3 条；
- `status` 返回该工作区识海统计、今日写入/日记计数与工作区路径；
- 工作区由调用会话（`exec.agent.session`）的位置决定；`onlyWorkspace=true` 时不在已注册工作区内的会话会被拒绝。

## 配置
`enabled`、`python`、`folderName`、`stateDir`、`autoInit`、`injectEachTurn`、`includeCard`、`onlyWorkspace`、`top`、`maxChars`、`registerTools`、`maxWritesPerDay`、`maxDiariesPerDay`；可选 `templateDir` 覆盖内置模板目录。

## 已知边界
- 召回是字面/标签 + 单跳图，不是向量语义检索；
- 注入在 host 进程同步调用 Python，每次约百毫秒级；
- 不自动写回核心事实，不做定时任务与备份（按各工作区 README 第九节自行安排）；
- 新工作区的角色卡是模板里的示例人格「小鲸鱼」，用户可在 `<工作区>/memory-framework/roles/persona.md`、`ops.md` 修改后重跑 `node roles/build-card.mjs`。
