#!/usr/bin/env node
/**
 * Лаунчер ВИШ AI — копия корневого index.js ВИШбота для того же egg'а
 * Pterodactyl ("nodejs_18"), чей образ Node старше нужного. On Node >= 22.19 it runs dist/main.js with
 * the current binary. Otherwise it downloads a portable Node 22 into .runtime/
 * once, installs the (pure-JS) dependencies with it and starts the bot.
 * Uses only syntax available on Node 18.
 */
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REQUIRED = [22, 19, 0];
const NODE_VERSION = process.env.BOT_NODE_VERSION || "22.23.2";
const NODE_FLAGS = ["--disable-warning=ExperimentalWarning"]; // node:sqlite still prints one on 22.x
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const RUNTIME_DIR = path.join(ROOT, ".runtime");
const ENTRY = path.join(ROOT, "dist", "main.js");
// SHA-256 архивов Node по умолчанию (nodejs.org/dist/v22.23.2/SHASUMS256.txt).
// Своя версия в BOT_NODE_VERSION сверяется с SHASUMS256.txt той же версии.
const PINNED_SHA256 = {
  "node-v22.23.2-linux-x64.tar.gz": "b294a556e639d64338823920e5866c21c02741742d2e1529ee1a225c1ec9252a",
  "node-v22.23.2-linux-arm64.tar.gz": "013b59cfd2819703a6f4a14ab891fc46fc2a4e3f5bcd92de3fb4929b43e35b30",
};

function versionOk(v) {
  const p = v.replace(/^v/, "").split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (p[i] > REQUIRED[i]) return true;
    if (p[i] < REQUIRED[i]) return false;
  }
  return true;
}

function archName() {
  if (process.arch === "x64") return "x64";
  if (process.arch === "arm64") return "arm64";
  throw new Error(`Unsupported architecture ${process.arch}`);
}

function download(url, dest) {
  return new Promise((resolve, reject) => {
    const get = (u, redirects) => {
      https
        .get(u, (res) => {
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects < 5) {
            res.resume();
            get(new URL(res.headers.location, u).toString(), redirects + 1);
            return;
          }
          if (res.statusCode !== 200) {
            res.resume();
            reject(new Error(`HTTP ${res.statusCode} for ${u}`));
            return;
          }
          // Файл открываем только под удачный ответ; оборванная закачка удаляется.
          const file = fs.createWriteStream(dest);
          const fail = (err) => {
            file.destroy();
            fs.rm(dest, { force: true }, () => reject(err));
          };
          res.on("error", fail);
          file.on("error", fail);
          res.pipe(file);
          file.on("finish", () => file.close(resolve));
        })
        .on("error", reject);
    };
    get(url, 0);
  });
}

function sha256File(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/** Ожидаемый хэш: зашитый для версии по умолчанию, иначе из SHASUMS256.txt релиза. */
async function expectedSha256(name) {
  if (PINNED_SHA256[name]) return PINNED_SHA256[name];
  const sums = path.join(RUNTIME_DIR, `SHASUMS256-${NODE_VERSION}.txt`);
  await download(`https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt`, sums);
  const line = fs.readFileSync(sums, "utf8").split("\n").find((l) => l.trim().endsWith(`  ${name}`));
  fs.rmSync(sums, { force: true });
  if (!line) throw new Error(`no checksum for ${name} in SHASUMS256.txt`);
  return line.trim().split(/\s+/)[0];
}

async function ensureRuntime() {
  const home = path.join(RUNTIME_DIR, `node-v${NODE_VERSION}-linux-${archName()}`);
  const bin = path.join(home, "bin", "node");
  if (fs.existsSync(bin)) return { bin, home };
  fs.mkdirSync(RUNTIME_DIR, { recursive: true });
  const name = `node-v${NODE_VERSION}-linux-${archName()}.tar.gz`;
  const tar = path.join(RUNTIME_DIR, name);
  console.log(`[launcher] Node ${process.version} is too old, downloading portable Node ${NODE_VERSION}…`);
  await download(`https://nodejs.org/dist/v${NODE_VERSION}/${name}`, tar);
  const want = await expectedSha256(name);
  const got = sha256File(tar);
  if (got !== want) {
    fs.rmSync(tar, { force: true });
    throw new Error(`portable Node checksum mismatch for ${name}: got ${got}, want ${want}`);
  }
  // --no-same-permissions/--touch keep tar from calling utime(), which some hosts forbid.
  execFileSync("tar", ["-xzf", tar, "-C", RUNTIME_DIR, "--touch", "--no-same-owner"]);
  fs.unlinkSync(tar);
  if (!fs.existsSync(bin)) throw new Error("portable Node extraction failed");
  console.log(`[launcher] portable Node ready at ${bin}`);
  return { bin, home };
}

/** Re-install dependencies once per lockfile+runtime, using the runtime that will load them. */
function ensureDependencies(runtime) {
  const lock = path.join(ROOT, "package-lock.json");
  const hash = createHash("sha1").update(fs.existsSync(lock) ? fs.readFileSync(lock) : "").update(NODE_VERSION).digest("hex").slice(0, 12);
  const stamp = path.join(ROOT, "node_modules", ".vish-ai-runtime");
  if (fs.existsSync(stamp) && fs.readFileSync(stamp, "utf8").trim() === hash) return;
  console.log("[launcher] installing dependencies with the portable runtime…");
  const npmCli = path.join(runtime.home, "lib", "node_modules", "npm", "bin", "npm-cli.js");
  const args = [npmCli, fs.existsSync(lock) ? "ci" : "install", "--omit=dev", "--no-audit", "--no-fund"];
  execFileSync(runtime.bin, args, { cwd: ROOT, stdio: "inherit", env: { ...process.env, PATH: `${path.join(runtime.home, "bin")}:${process.env.PATH ?? ""}` } });
  fs.writeFileSync(stamp, hash);
}

function launch(bin) {
  const child = spawn(bin, [...NODE_FLAGS, ENTRY], { cwd: ROOT, stdio: "inherit", env: process.env });
  const forward = (sig) => () => child.kill(sig);
  process.on("SIGINT", forward("SIGINT"));
  process.on("SIGTERM", forward("SIGTERM"));
  child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
}

async function main() {
  if (!fs.existsSync(ENTRY)) {
    console.error(`[launcher] ${ENTRY} not found. Run "npm run build" (or deploy the built dist/).`);
    process.exit(1);
  }
  if (versionOk(process.version) && !process.env.BOT_FORCE_PORTABLE) {
    launch(process.execPath);
    return;
  }
  const runtime = await ensureRuntime();
  ensureDependencies(runtime);
  launch(runtime.bin);
}

main().catch((err) => {
  console.error("[launcher] fatal:", err);
  process.exit(1);
});
