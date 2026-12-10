# auto-commit-hook

给 ZCode、WorkBuddy、Claude Code、Antigravity (agy)、Qoder、Kimi Code、MiniMax Code 用的 git 检查点 skill。每个 agent 回合结束，它把工作区变更提交一次：Conventional Commits 主题，正文由 AI 生成；模型不可用时退回本地规则。`.env`、密钥这类敏感文件会被排除在提交外。任何情况下都不阻塞回合。

## 安装 skill

三种方式效果一样，都是把 skill 目录装到 `~/.agents/skills/auto-commit-hook/`。只装 skill，不注册 hook。装好之后想启用每回合自动提交，在 agent 对话框输入「安装 hook」。启用、暂停、恢复、卸载、更新、查看状态、配置模型（config.json）这些对话短语见 `auto-commit-hook/SKILL.md`。

### 方式一：curl（无需 git）

```bash
curl -fsSL https://raw.githubusercontent.com/netcaty/skill/main/install.sh | bash
```

### 方式二：git clone

```bash
git clone https://github.com/netcaty/skill
./skill/install.sh
```

脚本发现旁边的 `auto-commit-hook/` 目录时会直接本地拷贝，不联网。也可以手动把 `auto-commit-hook/` 整个复制到 `~/.agents/skills/`。

### 方式三：agent 对话框安装

不敲命令，把下面这行发进 agent 对话框，让 agent 代为安装：

```
直接执行 curl -fsSL https://raw.githubusercontent.com/netcaty/skill/main/install.sh | bash
```

agent 会先请求执行权限，确认后即完成安装。Windows 下 agent 会自动改用 Git Bash 执行。

## 依赖

| 步骤 | 需要什么 |
|---|---|
| 安装 skill | bash + curl + tar（方式一、方式三）或 git（方式二）。Windows 用 Git Bash，macOS 用自带 bash |
| 启用 hook | `bash scripts/run.sh install`。它会自动找可用的 node，没有的话再找 ZCode、CodeBuddy、WorkBuddy、Kimi Code、MiniMax Code 的 Electron 主程序，Windows 和 macOS 的安装路径都会探测；另外需要 git + bash |
| 运行 hook（每回合） | git + bash。AI 提交信息要手动配好端点：`config --url --model --key-file <文件>`，key 也可以来自 `AUTOCOMMIT_LLM_KEY*` 环境变量。没配置或调用失败时，提交信息退回文件列表式 `chore:` |

## 目录结构

```
auto-commit-hook/            ← skill 本体（即安装到 ~/.agents/skills/ 的内容）
├── SKILL.md                 ← skill 说明与常用命令
├── references/              ← 详细文档：环境变量、排错、安全
├── hooks/
│   ├── auto-commit.sh       ← Stop hook：守卫、暂存、提交，永远 exit 0
│   └── auto-commit-msg.cjs  ← 把 agent 最终回复转成 Conventional Commits 信息
└── scripts/
    ├── lib.cjs              ← 配置合并、hook 检测、bash 探测、暂停标记
    ├── install.cjs / uninstall.cjs / disable.cjs / enable.cjs / status.cjs / config.cjs
    └── run.sh               ← 脚本运行器：自动发现 node / agent Electron，子命令 install / uninstall / disable / enable / status / config
install.sh                   ← 本文件所在的一键安装脚本
readme.md
```
