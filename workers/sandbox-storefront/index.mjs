import { WorkerEntrypoint } from "cloudflare:workers"
import pg from "pg"
import { listSandboxOrders } from "./orders.mjs"

export { default, BucketCachePurge, DOQueueHandler, DOShardedTagCache } from "../../.open-next/worker.js"

export class SandboxOrders extends WorkerEntrypoint {
  async listOrders(offset, limit) {
    const connectionString = this.env.DATABASE_URL
    if (this.env.PAYHERE_MODE !== "sandbox" || !connectionString
      || new URL(connectionString).pathname !== "/payhere_sandbox") {
      throw new Error("Sandbox order database is unavailable")
    }
    const db = new pg.Client({ connectionString, connectionTimeoutMillis: 8000 })
    try {
      await db.connect()
      return await listSandboxOrders(db, offset, limit)
    } catch {
      throw new Error("Sandbox orders could not be loaded")
    } finally {
      await db.end()
    }
  }
}
