#!/usr/bin/env node
/**
 * One-command launcher for the integrated Penguin + World Live Runtime stack.
 *
 * Usage:
 *   pnpm world:integrated
 *   node scripts/start-world-integrated.mjs --port 7378 --home ./tmp-world-home --copy-models-from "$HOME/.penguin/data"
 *
 * Safely runs on an isolated port & PENGUIN_HOME so existing local Penguin installations are never disturbed.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");

function printHelp() {
  console.log(`
Penguin World 一体化启动器 (world:integrated)

用法:
  pnpm world:integrated [选项]
  node scripts/start-world-integrated.mjs [选项]

选项:
  --port <端口>               监听端口（默认: 7378）
  --host <地址>               监听地址（默认: 127.0.0.1）
  --home <目录>               隔离的 PENGUIN_HOME 数据目录（默认: ~/.penguin/world-integrated-data）
  --copy-models-from <目录>   安全只读地仅复制项目模型配置 (.project_config.toml) 到隔离目录（绝不修改源目录）
  --overwrite-models          配合 --copy-models-from，强制覆盖目标目录中已有的模型配置
  --world-runtime <路径>      指定 world-im runtime.mjs 路径（默认自动探测）
  --seed-password <密码>      可选：初始化固定管理员密码（用于自动化测试）
  -h, --help                  显示帮助信息
`.trim());
}

function parseArgs(argv) {
  const opts = {
    port: process.env.PORT || "7378",
    host: process.env.HOST || "127.0.0.1",
    home: process.env.PENGUIN_HOME || path.join(os.homedir(), ".penguin", "world-integrated-data"),
    copyModelsFrom: null,
    overwriteModels: false,
    worldRuntime: process.env.PENGUIN_WORLD_RUNTIME_PATH || null,
    seedPassword: process.env.PENGUIN_SEED_ADMIN_PASSWORD || null,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      printHelp();
      process.exit(0);
    } else if (arg === "--port" && argv[i + 1]) {
      opts.port = argv[++i];
    } else if (arg.startsWith("--port=")) {
      opts.port = arg.slice("--port=".length);
    } else if (arg === "--host" && argv[i + 1]) {
      opts.host = argv[++i];
    } else if (arg.startsWith("--host=")) {
      opts.host = arg.slice("--host=".length);
    } else if (arg === "--home" && argv[i + 1]) {
      opts.home = argv[++i];
    } else if (arg.startsWith("--home=")) {
      opts.home = arg.slice("--home=".length);
    } else if (arg === "--copy-models-from" && argv[i + 1]) {
      opts.copyModelsFrom = argv[++i];
    } else if (arg.startsWith("--copy-models-from=")) {
      opts.copyModelsFrom = arg.slice("--copy-models-from=".length);
    } else if (arg === "--overwrite-models") {
      opts.overwriteModels = true;
    } else if (arg === "--world-runtime" && argv[i + 1]) {
      opts.worldRuntime = argv[++i];
    } else if (arg.startsWith("--world-runtime=")) {
      opts.worldRuntime = arg.slice("--world-runtime=".length);
    } else if (arg === "--seed-password" && argv[i + 1]) {
      opts.seedPassword = argv[++i];
    } else if (arg.startsWith("--seed-password=")) {
      opts.seedPassword = arg.slice("--seed-password=".length);
    }
  }
  return opts;
}

function expandHome(p) {
  if (!p) return p;
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

function resolveWorldRuntime(explicitPath) {
  const candidates = [
    explicitPath,
    path.join(repoRoot, "plugins", "world-receiver", "runtime", "node_modules", "world", "src", "runtime.mjs"),
    path.resolve(repoRoot, "..", "world-im", "src", "runtime.mjs"),
  ].filter(Boolean);
  for (const c of candidates) {
    const abs = path.resolve(expandHome(c));
    if (fs.existsSync(abs)) return abs;
  }
  return null;
}

/**
 * Safely copies ONLY `.project_config.toml` model config files from `srcRoot` into `dstRoot`.
 * Strictly read-only on `srcRoot` — never touches, locks, or modifies anything in `srcRoot`.
 */
function copyProjectModels(srcRoot, dstRoot, overwrite) {
  const absSrc = path.resolve(expandHome(srcRoot));
  const absDst = path.resolve(expandHome(dstRoot));
  if (absSrc === absDst) {
    console.warn("[world:integrated] --copy-models-from 与目标 --home 相同，已跳过复制。");
    return [];
  }
  if (!fs.existsSync(absSrc)) {
    console.warn(`[world:integrated] 源目录不存在，已跳过模型配置复制: ${absSrc}`);
    return [];
  }

  const projectsRoot = fs.existsSync(path.join(absSrc, "projects"))
    ? path.join(absSrc, "projects")
    : absSrc;

  const copied = [];
  let firstConfigSource = null;
  let hasDefaultProjectConfig = false;

  for (const entry of fs.readdirSync(projectsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const srcCfg = path.join(projectsRoot, entry.name, ".project_config.toml");
    if (!fs.existsSync(srcCfg)) continue;
    if (!firstConfigSource) firstConfigSource = srcCfg;
    if (entry.name === "default_project") hasDefaultProjectConfig = true;

    const dstDir = path.join(absDst, "projects", entry.name);
    const dstCfg = path.join(dstDir, ".project_config.toml");
    if (!overwrite && fs.existsSync(dstCfg)) continue;
    fs.mkdirSync(dstDir, { recursive: true });
    fs.copyFileSync(srcCfg, dstCfg);
    copied.push(entry.name);
  }

  // Ensure default_project also receives model config if the source used another project id.
  if (!hasDefaultProjectConfig && firstConfigSource) {
    const dstDir = path.join(absDst, "projects", "default_project");
    const dstCfg = path.join(dstDir, ".project_config.toml");
    if (overwrite || !fs.existsSync(dstCfg)) {
      fs.mkdirSync(dstDir, { recursive: true });
      fs.copyFileSync(firstConfigSource, dstCfg);
      copied.push("default_project");
    }
  }

  return copied;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const port = Number(opts.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(`[world:integrated] 无效端口: ${opts.port}`);
    process.exit(1);
  }

  const serverEntry = path.join(repoRoot, "packages", "server", "dist", "index.js");
  if (!fs.existsSync(serverEntry)) {
    console.error(
      `[world:integrated] 未找到服务端构建产物: ${serverEntry}\n请先运行构建：\n  pnpm --filter @prismshadow/penguin-library-messaging build && pnpm --filter @prismshadow/penguin-server build && pnpm --filter @prismshadow/penguin-web build`,
    );
    process.exit(1);
  }

  const webDistCandidates = [
    path.join(repoRoot, "packages", "web", "dist"),
    path.join(repoRoot, "packages", "server", "web-dist"),
  ];
  const webDist = webDistCandidates.find((d) => fs.existsSync(path.join(d, "index.html")));
  if (!webDist) {
    console.warn(
      "[world:integrated] 警告：未找到前端 Web 构建产物 (packages/web/dist)，将仅提供 API 服务。可运行 `pnpm --filter @prismshadow/penguin-web build` 生成界面。",
    );
  }

  const targetHome = path.resolve(expandHome(opts.home));
  fs.mkdirSync(targetHome, { recursive: true });

  let copiedProjects = [];
  if (opts.copyModelsFrom) {
    copiedProjects = copyProjectModels(opts.copyModelsFrom, targetHome, opts.overwriteModels);
  }

  const worldRuntimePath = resolveWorldRuntime(opts.worldRuntime);
  const url = `http://${opts.host}:${port}`;

  console.log("=================================================================");
  console.log("  Penguin World Integrated 实时闭环环境已启动");
  console.log("=================================================================");
  console.log(`  访问地址:        ${url}`);
  console.log(`  隔离数据目录:    ${targetHome}`);
  console.log(`  World 运行时:    ${worldRuntimePath ?? "未检测到 world-im（回退模式）"}`);
  console.log(`  Web 静态资源:    ${webDist ?? "未构建"}`);
  if (opts.copyModelsFrom) {
    console.log(
      `  模型配置复用:    ${copiedProjects.length > 0 ? `已安全复制项目 [${copiedProjects.join(", ")}]` : "目标目录已有模型配置或源目录无 .project_config.toml"}`,
    );
  }
  console.log("-----------------------------------------------------------------");
  console.log(`  运行时健康检查:  GET  ${url}/api/world/runtime/status`);
  console.log(`  平台协议帧接入:  POST ${url}/api/world/runtime/ingest`);
  console.log(`  外发投递回执:    GET  ${url}/api/world/runtime/outbox`);
  console.log("  提示: 首次启动请点击下方服务端输出的一键认领链接完成本机登录。");
  console.log("=================================================================\n");

  const env = {
    ...process.env,
    HOST: opts.host,
    PORT: String(port),
    PENGUIN_HOME: targetHome,
    ...(webDist ? { PENGUIN_WEB_DIST: webDist } : {}),
    ...(worldRuntimePath ? { PENGUIN_WORLD_RUNTIME_PATH: worldRuntimePath } : {}),
    ...(opts.seedPassword ? { PENGUIN_SEED_ADMIN_PASSWORD: opts.seedPassword } : {}),
  };

  const child = spawn(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", serverEntry],
    {
      cwd: repoRoot,
      env,
      stdio: "inherit",
    },
  );

  const forwardSignal = (sig) => {
    if (!child.killed) child.kill(sig);
  };
  process.on("SIGINT", () => forwardSignal("SIGINT"));
  process.on("SIGTERM", () => forwardSignal("SIGTERM"));

  child.on("exit", (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    process.exit(code ?? 0);
  });
}

main();
