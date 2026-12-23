# svn-merge-tool

[English](README.md)

逐条合并指定 SVN 修订版本的 CLI 工具，支持自动冲突解决、忽略规则和合并提交信息生成。

## 功能特性

- 逐条执行 `svn merge -c`，自动解决冲突
- **文本 / 属性冲突** → 接受对方修改（`theirs-full`）
- **树冲突** → 优先尝试 `theirs-full`，仍存在且无普通冲突时使用 `working`
- **忽略规则** — 匹配 `ignore-merge` 的路径始终丢弃（revert），即使没有产生冲突
- `--dry-run` 模式 — 预览待合并的修订版本及其日志，不执行任何实际修改
- `--commit` — 合并成功后自动执行 `svn commit`，以生成的合并信息作为提交日志
- 控制台仅显示精简进度（带颜色），完整日志实时写入 `svnmerge-<时间戳>.log`
- 提交信息（修订版本范围 + `svn log` 正文）追加到日志文件末尾
- 合并前自动执行 `svn update`，检测工作副本脏状态并提示 `[y/N]`
- 支持 YAML 配置文件，从当前目录向上自动查找

## 安装

```bash
npm install -g svn-merge-tool
```

> 需要 Node.js ≥ 18 且 `svn` 在 PATH 中可用。

### 从源码安装（开发模式）

```bash
git clone https://github.com/<you>/svn-merge-tool.git
cd svn-merge-tool
npm install
npm link
```

## 用法

```
svn-merge-tool [选项]

选项:
  -c, --config <path>       YAML 配置文件路径
  -w, --workspace <path>    SVN 工作副本目录
  -f, --from <url>         合并来源分支 URL
  -r, --revisions <list>    修订版本或范围，例如 1001,1002-1005,1008
  -o, --output <path>       输出文件目录（覆盖配置中的 output）
  -i, --ignore <paths>      逗号分隔的忽略路径（追加到配置的 ignore 列表）
  -V, --verbose             在控制台显示 ignored/reverted 文件详情
  -d, --dry-run             列出待合并修订版本及日志，不执行合并
  -C, --commit              合并成功后自动执行 svn commit（使用生成的合并信息）
  -v, --version             显示版本号
  -h, --help                显示帮助
```

### 示例

```bash
# 自动向上查找 svnmerge.yaml
svn-merge-tool -r 84597-84608,84610

# 预览待合并修订版本，不执行合并
svn-merge-tool -d
svn-merge-tool -d -r 84597-84610

# 合并后自动提交，使用生成的合并信息作为日志
svn-merge-tool -r 1001 -C

# 命令行传入忽略路径（追加到配置文件的 ignore 列表）
svn-merge-tool -r 1001 -i src/thirdparty/generated,assets/auto

# 指定配置文件
svn-merge-tool -c ./svn.yaml -r 84597-84608,84610

# 全部通过命令行参数指定
svn-merge-tool -w /path/to/copy -f http://svn.example.com/branches/feature -r 1001,1002

# 覆盖配置文件中的 workspace
svn-merge-tool -c ./svn.yaml -w /path/to/override -r 1001,1002,1003

# 显示忽略/还原文件详情
svn-merge-tool -V -r 1001,1002
```

## 配置文件

工具从当前目录开始向上查找 `svnmerge.yaml`（或 `.yml`）。

```yaml
workspace: /path/to/working-copy
from: http://svn.example.com/branches/feature
output: /logs/svn             # 可选
commit: true                  # 可选：合并成功后自动 svn commit
verbose: false                # 可选：显示 ignored/reverted 详情（等同于 -V）
ignore:
  - src/thirdparty/generated
  - assets/auto-generated/catalog.json
```

| 字段        | 说明                                                                                       |
| ----------- | ------------------------------------------------------------------------------------------ |
| `workspace` | SVN 工作副本路径                                                                           |
| `from`      | 合并来源分支 URL（等同于 `-f`）                                                            |
| `output`    | 输出文件目录。绝对路径或相对于 workspace 的路径，默认为 workspace 下的 `.svnmerge/` 目录。 |
| `commit`    | 设为 `true` 则合并成功后自动执行 `svn commit`（等同于 `-C`）                               |
| `verbose`   | 设为 `true` 则在控制台显示 ignored/reverted 文件详情（等同于 `-V`）                        |
| `ignore`    | 需要始终丢弃的工作副本相对路径（文件或目录）。`-i` 传入的路径会追加到此列表。              |

命令行选项 `-w`、`-f`、`-o`、`-V`、`-C` 会覆盖配置文件中的对应值。

## 输出说明

### 控制台（每条修订）

```
[1/13] r84597  8%  (2 conflict(s))
  [TREE    ][F]  src/gameplay/module/FooSystem.lua  (working)
  [TREE    ][F]  src/gameplay/module/BarSystem.lua  (working)
[2/13] r84598  15%  ✓
```

加上 `-v` 后还会显示忽略/还原条目（灰色）：

```
[1/13] r84597  8%  (2 conflict(s), 2 ignored)
  [TREE    ][F]  src/gameplay/module/FooSystem.lua  (working)
  [TEXT    ][F]  src/thirdparty/generated/hero/buff.xlsx  (ignored)
  [NONE    ][F]  src/thirdparty/generated/hero/skill.xlsx  (ignored)
```

### 合并摘要（所有修订完成后）

```
Merge Summary:
  Tree Conflicts (2):
    [F]  src/gameplay/module/FooSystem.lua  (working)
    [F]  src/gameplay/module/BarSystem.lua  (working)
```

加上 `-v` 后还会显示 ignored / Ignored 分组。

### 输出文件

日志文件写入 `output` 目录（默认为 workspace 下的 `.svnmerge/` 目录）。

| 文件                          | 说明                                       |
| ----------------------------- | ------------------------------------------ |
| `svnmerge-yyyymmddhhmmss.log` | 完整合并日志实时写入，提交信息块追加在最后 |

## 冲突解决规则

| 冲突类型                   | 处理方式                                       |
| -------------------------- | ---------------------------------------------- |
| 树冲突                     | `svn resolve --accept working`（保留本地）     |
| 文本冲突                   | `svn resolve --accept theirs-full`（接受对方） |
| 属性冲突                   | `svn resolve --accept theirs-full`（接受对方） |
| 忽略路径（有冲突）         | 强制改为 `working`，灰色显示                   |
| 忽略路径（无冲突但有修改） | `svn revert`，灰色显示为 `(ignored)`           |

## 技术栈

- TypeScript 5.5 + ts-node 10.9（直接运行，无需预编译）
- [commander](https://github.com/tj/commander.js) — CLI 参数解析
- [js-yaml](https://github.com/nodeca/js-yaml) — YAML 配置解析

## 更新日志

### 1.0.11
- 修复：收集自动提交目标时忽略 `svn status` 的冲突汇总文本，避免把 `of conflicts:` 等伪路径传给 SVN 并触发 `E020024`
- 测试：新增覆盖普通修改、文本/树冲突及冲突汇总输出的回归测试

### 1.0.10
- 修复：自动提交改用临时文件传递提交说明和变更路径清单，避免大规模合并时 Windows 因命令行参数过长触发 `ENAMETOOLONG`

### 1.0.8
- 修复：合并后仅有属性变更的路径现在会保留在后置变更检测中，因此工作副本根目录这类 `svn:mergeinfo` 更新也会被自动提交纳入

### 1.0.7
- 修复：不带 `-r` 自动发现 eligible 修订版本时，不再弹出第二次合并确认
- 修复：`Tree Conflicts (N + M ignored)` 标题行在所有条目均为 ignored 时改为灰色显示
- 修复：所有忽略路径（无论是冲突 ignored 还是 revert 的）统一显示为 `(ignored)`，不再混用 `(reverted)`
- 修复：Merge Summary 中的 `Reverted (N Ignored):` 分组改名为 `Ignored (N):`
- 修复：自动提交（`-C`）现在只提交合并过程中实际有变更的文件，排除被 revert 的忽略路径

### 1.0.6
- 不管是否传 `-r` 参数，合并前均显示日志预览并弹出 `[y/N]` 确认提示
- 控制台及日志文件中的 "Conflict Summary" 统一改名为 "Merge Summary"
- 合并完成后自动将 Merge Message 复制到系统剪贴板（Windows/macOS/Linux）
- `~/.svnmergerc` 新增 `copyToClipboard` 配置项（默认 `true`），设为 `false` 可关闭
- 复制剪贴板操作同步写入日志文件

### 1.0.5
- 自动提交逻辑调整：若有冲突路径**不在** `ignore` 列表中，无论冲突以何种方式处理，均阻止自动 commit
- Verbose 模式（`-V`）下，即使所有冲突均为 ignored，也会打印 Merge Summary
- `package.json` 补充 `license`、`repository`、`homepage`、`bugs` 字段

### 1.0.4
- `-d, --dry-run`：预览待合并修订版本及日志，不执行合并
- `-i, --ignore <paths>`：命令行传入忽略路径（逗号分隔），追加到配置的 `ignore` 列表
- `-C, --commit` / `commit: true`：合并成功后自动 `svn commit`，使用生成的提交信息
- 短标志调整：`-V` 改为 `--verbose`，`-v` 改为 `--version`
- `-f, --from` 替代 `--from-url`；YAML 键重命名：`fromUrl`→`from`、`outputDir`→`output`、`ignoreMerge`→`ignore`
- 配置文件名从 `svn-merge-tool.yaml` 改为 `svnmerge.yaml`
- 日志文件改名为 `svnmerge-yyyymmddhhmmss.log`；提交信息追加到日志末尾，不再单独生成 `message.txt`
- 配置加载后打印最终参数（workspace、from、output、ignore、verbose、dry-run、commit、revisions）
- 修复：所有冲突均已解决或 ignored 时，之前错误地跳过自动提交；现在只有 `svn resolve` 真正失败才阻止提交
- 修复：自动提交跳过消息现在会列出具体的失败/未解决冲突的修订号

### 1.0.3
- YAML 配置字段重命名为小驼峰格式：`fromUrl`、`outputDir`、`ignoreMerge`
- 新增 `outputDir` 配置字段：自定义 `svn-merge-tool.log` 和 `svn-merge-message.txt` 的输出目录
- `-r` 参数改为可选：不传时自动查询所有 eligible 修订版本（`svn mergeinfo --show-revs eligible`）并提示确认后合并
- 文档和帮助文本中的路径示例改为 Unix 风格

### 1.0.2
- 新增 `-v / --verbose` 参数：ignored 和 reverted 文件详情默认不显示，加 `-v` 才输出到控制台
- 树冲突以**红色**显示，文本/属性冲突以黄色显示
- 冲突汇总现在同步写入 `svn-merge-tool.log`
- `svn-merge-tool.log` 和 `svn-merge-message.txt` 生成在 workspace 目录下（而非 cwd）

### 1.0.1
- 修复：`package.json` 中 `bin` 路径多余的 `./` 前缀

### 1.0.0
- 初始版本
- 逐条修订合并并自动解决冲突
- YAML 配置文件支持 `ignore-merge` 列表
- 实时日志流写入
- 合并信息文件生成
- 合并前 `svn update` 和脏状态检查

## License

MIT
## 非交互合并接口（供多分支调度器调用）

待合并版本按分支根的 mergeinfo 记录筛选，根目录已有合并记录的历史子目录缺口不会自动重新合并。

合并中间批次成功且 SVN 通知只包含可识别的普通更新时，使用非递归状态检查读取通知路径、相关父目录和之前的变更路径。存在冲突、结构变更、忽略或受保护路径、异常通知或局部查询失败时，自动使用全量状态检查。更新后以及合并汇总前始终执行完整状态检查，提交前再次校验计划内变更。

`svnmerge --managed` 从标准输入读取单个 JSON 请求，按指定工作副本和 revision 执行合并。输出为逐行 JSON 事件，包含 `progress`、`log` 和最终 `result`。该入口读取工作副本根目录的 `svnmerge.yaml`（或 `.yml`）以及 `~/.svnmergerc` 中的全局忽略规则，保留 `ignore-on-commit` 成员并报告未解决冲突。调用者负责统一决定何时提交，配置中的 `commit: true` 不会触发该入口提交。

PowerShell 调用示例：

```powershell
@{workspace='D:/project/release'; from='https://svn.example.com/project/trunk'; revisions=@(1001,1002)} | ConvertTo-Json -Compress | svnmerge --managed
```

Node.js 调度器也可以通过 `require('svn-merge-tool/dist/engine/index.js')` 使用同一引擎，`mergeBranch` 接受指定 revision 并返回结构化结果，`checkProtected` 和 `commitBranch` 在统一确认前后校验并提交计划内变更。`withLogSink` 将 SVN 日志传递给调用者，`engineApiVersion` 用于检查接口兼容性。
