# Agent instructions

## Architecture

mcpx 1.0 is a static argc CLI (`src/index.ts`, `defineArgc`) plus a stateless
REPL (`@celados/argc-repl`, `sessions: false`) over the user's MCP servers. The
MCP Runtime (`mcpxd`, `src/runtime*.ts`) owns sessions, credentials, accounts
and the schema cache; the CLI reaches it only through `src/runtime-access.ts`.
Map and conventions: `README.md` (Development) and `GLOSSARY.md`.

- No per-tool CLI commands and no `@`-prefixed control commands: tools are
  REPL functions (`src/repl/servers.ts`), discovery is `server.list` and
  `tool.{list,search,peek}` (`src/commands/`), all reading one projection
  (`src/catalog.ts`).
- REPL modules in `src/repl/` export the guest contract: `fs.ts` exports are
  projected into `fs.d.ts` by the build, so keep their types ESNext-only.
- Build with `bun run build` (`build.vite.config.ts`); docs and REPL bindings
  only exist in the built bundle. Source runs (`bun src/main.ts`) run every
  command except `--help` / `@doc.*`.

## Agent skills

### Issue tracker

Issues and build specifications are tracked in GitHub Issues for `celados/mcpx`. See `docs/agents/issue-tracker.md`.

### Triage labels

Use the canonical triage labels defined in `docs/agents/triage-labels.md`.

### Domain docs

This is a single-context repository. Read `GLOSSARY.md` and relevant ADRs under `docs/adr/`. See `docs/agents/domain.md`.

### Oracle testing

- 新增或重构核心业务逻辑（状态机、并发/重试/幂等、存储/缓存一致性、协议编解码，尤其是 `src/authentication-coordinator.ts`、`src/runtime-session-pool.ts`、`src/daemon-protocol.ts`、`src/names.ts`、`src/runtime-stores.ts`）时，**优先用 Oracle Testing 验证核心不变量**，不要堆砌例举式手写单测；UI 样式与薄 CLI 胶水层不适用。
- 编写或评审 Oracle 前先读 `node_modules/@tanstack/oracles/skills/oracles-{design,review}/SKILL.md` 与 `node_modules/@tanstack/oracles/docs/oracle-checklist.md`（若处于团队 workspace 环境，一并参考 `~/workspace/docs/guide/oracle-testing/README.md` 与 `template/`）。
- 修改已被 `*.oracle.ts`（`owns`）认领的源码时：修 bug 必须先让扩展后的 Oracle 在旧实现上 **RED** 再改生产代码；改动契约规则须同步更新 law block、model 与 authority，禁止用生产输出反推模型（model hacking）或跳过/收窄测试凑绿灯。
- 运行全部 Oracle：`bun run test:oracles`；新增或重构核心状态机后，按目标模块跑变异检验：`bunx oracle-gaps --package . --config vitest.oracle.config.ts --source <file> --daemon`（PR 增量可用 `--diff-base <rev>`）。完成标准为**分类闭环**：缺失历史/观测/契约与死代码全部修完，契约允许替代解与工具缺陷记录 key 与证据，未决业务问题立即停下回执；同一 gap 经 2 轮调整仍存活则熔断升级，禁止死循环。

## Local install after every change

On the user's machines `mcpx` is the release bundle in `~/.local/bin`,
installed by `hq tool.update`. A change is not done when
it merges or releases. It is done when the user's local `mcpx` runs it. The
user does not watch for this, so do it without being asked:

1. After the release workflow for your change succeeds, check whether the tool is
   installed: `command -v mcpx`. If it is not, stop here.
2. Run `hq tool.update "{ tools: ['mcpx'] }"`. It prints `before -> after`.
3. Check your change with the installed binary, for example `mcpx --help` or the
   command you changed.
4. Put the `before -> after` line in your final report.

If the release failed, report that. Don't install a local build in its place.
