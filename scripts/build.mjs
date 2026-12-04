import { spawnSync } from "node:child_process"

const cloudflare = process.env.WORKERS_CI === "1"
const cli = cloudflare
  ? "./node_modules/@opennextjs/cloudflare/dist/cli/index.js"
  : "./node_modules/next/dist/bin/next"

const build = spawnSync(process.execPath, [cli, "build", ...process.argv.slice(2)], { stdio: "inherit" })
if (build.error) throw build.error
process.exitCode = build.status ?? 1

if (cloudflare && build.status === 0) await import("./prepare-worker-env.mjs")
