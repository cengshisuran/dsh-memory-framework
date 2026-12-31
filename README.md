# dsh-memory-framework

> 小鲸鱼四层记忆框架的 DSH 宿主插件（插件 v2.1.0，内置框架 v2.0.2）
> 仓库：<https://github.com/cengshisuran/dsh-memory-framework>

DSH 宿主插件：把四层记忆框架 v2.0.2 做成「按工作区自动初始化、按工作区生效」的能力。
启用本插件后，每个 DSH 工作区都会各自拥有一份 `<工作区>/memory-framework/`（L0 角色卡、L1 识海、L2 日记）；新建工作区时自动从插件内置模板初始化。

框架本身的完整配置文档（L0–L3 四层、召回算法、CLI、评测、安全边界）见 [`template/README.md`](template/README.md)；宿主插件的实现细节见 [`docs/DETAIL.md`](docs/DETAIL.md)。

## 行为
- **新建工作区自动初始化**：监听 `workspaceController.follow()` 的工作区变更流；baseline（启用前已存在的工作区）只登记、不写入，之后出现的新工作区立即初始化：复制内置 `template/` → 空的 `data/diaries.jsonl` → `memory.py init` 生成 `state/mind_graph.json`。
- **已有工作区懒初始化**：启用前已存在的工作区保持不动，首次在其会话里对话或调用 `memory_v202` 时按需初始化；不会批量改动已有工作区（如知识库）。
- **每轮注入**：`agent/pre-step` 第 1 步按会话所在工作区读取 `roles/card.md` 与 `memory.py render`（查询 = 对方最后一条真实用户消息），把结果作为 `plugin:dsh-memory-framework` 消息注入；召回与命中记录在各工作区的 `state/inject-log.jsonl`。
- **工具 `memory_v202`**：`recall` / `remember` / `diary` / `status`，按调用会话所在工作区读写；每日配额（主动写 8 条、日记 3 条）按工作区独立计数。
- 任何异常只记 warn，不打断宿主轮次。

## 安装
需要 Python 3.10+（CI 在 3.10 / 3.12 上跑回归测试；本机开发在 3.14）。

从 GitHub 克隆本仓库：

```bash
git clone https://github.com/cengshisuran/dsh-memory-framework.git
```

然后在 DSH 里用插件管理安装克隆下来的仓库根目录（绝对路径）：

```
plugin_manager action=install_bundle target=<...>/dsh-memory-framework
```

本地 link 目录改文件后，用 `plugin_manager action=set_plugin target=<entryId> enabled=true` 触发重载。

> 如果你之前装过本地版的 `@local/dsh-memory-v202`，请先停用旧 entry，再启用本插件，避免同一个工作区被两个插件同时注入。

## 配置（`cordis.patch.yml` 的 `dsh-memory-framework` 行）
- `enabled`：总开关（默认 true）
- `python`：Python 解释器路径（默认 `python`，从 PATH 解析；Windows 下若 PATH 里找不到，改成绝对路径即可）
- `folderName`：每个工作区内的框架目录名，默认 `memory-framework`
- `stateDir`：相对框架目录的状态目录，默认 `state`
- `autoInit`：是否自动初始化（默认 true；false 时只有已完整存在 `scripts/memory.py` 与 `state/mind_graph.json` 的工作区可用）
- `injectEachTurn` / `includeCard`：注入开关
- `onlyWorkspace`：只对已注册的 DSH 工作区生效（默认 true）
- `top` / `maxChars`：召回条数与注入字数上限（默认 5 / 400）
- `registerTools`：是否注册 `memory_v202` 工具（默认 true）
- `maxWritesPerDay`（默认 8）、`maxDiariesPerDay`（默认 3）

旧版的 `frameworkDir` 配置已不再使用。详见 docs/DETAIL.md。

## 测试
在 `template/` 目录下运行：

```bash
python scripts/test_memory_v202.py
python scripts/selftest25.py
```

（与 `.github/workflows/ci.yml` 中的回归测试一致。）

## 许可证
[MIT](LICENSE) © 2026 cengshisuran
