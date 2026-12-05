import "server-only"
import { getCloudflareContext } from "@opennextjs/cloudflare"
import { adminIdentity } from "./admin-auth"

type SandboxOrder = {
  id: string
  status: string
  total_lkr: number
  shipping_lkr: number
  created_at: Date | string
  customer: Record<string, string | null>
  order_items: { name: string; price_lkr: number }[]
}

export async function getAdminSandboxOrders(offset: number, limit: number) {
  await adminIdentity()
  if (globalThis.navigator?.userAgent !== "Cloudflare-Workers") return null
  try {
    const { env } = getCloudflareContext()
    const binding = (env as { SANDBOX_ORDERS?: {
      listOrders(offset: number, limit: number): Promise<SandboxOrder[]>
    } }).SANDBOX_ORDERS
    return binding ? await binding.listOrders(offset, limit) : null
  } catch {
    console.error("Sandbox orders service unavailable")
    return null
  }
}
