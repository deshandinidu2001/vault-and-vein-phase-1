import { Client } from "pg"

function connectionUrl(key) {
  const value = process.env[key] ?? ""
  if (!URL.canParse(value)) throw new Error(key + " must contain a Postgres URL")
  const url = new URL(value)
  if (!["postgresql:", "postgres:"].includes(url.protocol)) throw new Error(key + " must contain a Postgres URL")
  return url
}

const liveUrl = connectionUrl("DATABASE_URL")
const sandboxUrl = connectionUrl("SANDBOX_DATABASE_URL")
const computeHost = (url) => url.hostname.replace("-pooler.", ".")

if (!liveUrl.hostname.endsWith(".neon.tech") || !sandboxUrl.hostname.endsWith(".neon.tech")
  || liveUrl.pathname === "/payhere_sandbox" || sandboxUrl.pathname !== "/payhere_sandbox"
  || computeHost(liveUrl) === computeHost(sandboxUrl)) {
  throw new Error("Use the storefront database as the source and a separate payhere_sandbox Neon database as the target")
}

for (const url of [liveUrl, sandboxUrl]) url.searchParams.set("sslmode", "verify-full")

const source = new Client({ connectionString: liveUrl.href, connectionTimeoutMillis: 8000 })
const target = new Client({ connectionString: sandboxUrl.href, connectionTimeoutMillis: 8000 })
const fields = [
  "slug", "name", "gem_type", "cut", "carat", "length_mm", "width_mm", "depth_mm",
  "colour", "clarity", "treatment", "origin", "description", "price_lkr",
  "is_featured", "certified", "collections", "tint", "image_url", "gallery_urls",
]
const columns = fields.join(", ")
const sandboxStonePriceLkr = 100

try {
  await source.connect()
  await source.query("begin isolation level repeatable read read only")
  const { rows: products } = await source.query(`
    select p.id, ${fields.filter((field) => field !== "price_lkr").map((field) => "p." + field).join(", ")},
      $1::integer as price_lkr,
      case when p.status = 'reserved' and p.reserved_until <= now() then 'available'
           when p.status = 'reserved' then 'unavailable'
           else p.status end as status
    from public.products p join public.gem_categories c on c.slug = p.gem_type
    where p.is_published and not p.is_sample and p.archived_at is null and c.is_visible
  `, [sandboxStonePriceLkr])
  if (!products.length) throw new Error("The source catalogue returned no published listings")
  const { rows: categories } = await source.query(`
    select slug, name, is_builtin
    from public.gem_categories where is_visible and slug = any($1::text[])
  `, [[...new Set(products.map((product) => product.gem_type))]])
  await source.query("commit")

  await target.connect()
  await target.query("begin")
  await target.query(`
    insert into public.gem_categories (slug, name, is_builtin, is_visible)
    select slug, name, is_builtin, true
    from jsonb_populate_recordset(null::public.gem_categories, $1::jsonb)
    on conflict (slug) do update set name = excluded.name, is_visible = true
  `, [JSON.stringify(categories)])
  await target.query(`
    insert into public.products (id, ${columns}, status, is_published, is_sample)
    select id, ${columns}, status, true, false
    from jsonb_populate_recordset(null::public.products, $1::jsonb)
    on conflict (id) do update set
      ${fields.map((field) => field + " = excluded." + field).join(", ")},
      is_published = true, is_sample = false, archived_at = null,
      status = case when products.status in ('reserved', 'sold') then products.status else excluded.status end
  `, [JSON.stringify(products)])
  const { rowCount: hidden } = await target.query(`
    update public.products set is_published = false
    where is_published and not (id = any($1::uuid[]))
  `, [products.map(({ id }) => id)])
  await target.query("commit")
  console.log(`Synced ${products.length} published products. Hid ${hidden} sandbox-only or retired listings.`)
} catch (error) {
  // A failed SQL statement can include values. Show its SQLSTATE only.
  console.error("Sandbox catalogue sync failed:", error.code ?? error.name)
  process.exitCode = 1
} finally {
  await Promise.allSettled([source.end(), target.end()])
}
