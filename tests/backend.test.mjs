import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { readFile, readdir } from "node:fs/promises"
import { after, before, test } from "node:test"
import { PGlite } from "@electric-sql/pglite"
import { asPayHereAmount, checkoutHash, notification } from "../src/lib/payhere.ts"
import { productInput } from "../src/lib/admin-product.ts"
import { productPhotoUrl } from "../src/lib/product-photo.ts"
import { formatPrice } from "../src/lib/pricing.ts"
import { listSandboxOrders } from "../workers/sandbox-storefront/orders.mjs"

const db = new PGlite()
const mint = {
  slug: "mint", name: "Mint Stone", gem_type: "sapphire", cut: "Oval", carat: 2.14,
  length_mm: 8.30, width_mm: 6.40, depth_mm: 4.20, colour: "Green", clarity: "Eye clean",
  treatment: "Heated", origin: "Sri Lanka", description: "A test fixture.", price_lkr: 125000,
  is_published: true, is_sample: false, is_featured: false, certified: false, tint: "#227744", collections: [],
}
const customer = { first_name: "Example", last_name: "Customer", email: "buyer@example.test", payment_mode: "sandbox", payment_merchant: "000000" }

before(async () => {
  const migrations = new URL("../prisma/migrations/", import.meta.url)
  for (const name of (await readdir(migrations)).filter(name => /^\d/.test(name)).sort()) {
    await db.exec(await readFile(new URL(name + "/migration.sql", migrations), "utf8"))
  }
  await db.exec("create role store_guest")
})
after(() => db.close())

test("combined request limits preserve both quotas, reclaim expired buckets and restrict execution", async () => {
  assert.equal((await db.query("select has_function_privilege('store_guest','public.permit_store_request(text,text,integer)','execute') as allowed")).rows[0].allowed, false)
  await db.query("insert into public.rate_limits values ('stale', now() - interval '2 days', 1)")
  const hit = async (source, email, max) => (await db.query("select public.permit_store_request($1,$2,$3) as ok", [source,email,max])).rows[0].ok
  assert.equal(await hit("first","one",1), true)
  assert.equal(await hit("first","two",1), false)
  for (let i=0; i<6; i++) assert.equal(await hit("other","two",30), true)
  assert.equal(await hit("other","two",30), false)
  assert.equal((await db.query("select key from public.rate_limits where key='stale'")).rows.length, 0)
})

async function stone(overrides = {}) {
  const input = { ...mint, slug: randomUUID(), ...overrides }
  const fields = Object.keys(input)
  const query = await db.query(
    "insert into public.products (" + fields.join(",") + ") values (" + fields.map((_, index) => "$" + (index + 1)).join(",") + ") returning *",
    Object.values(input),
  )
  return query.rows[0]
}

async function reserve(ids, token = randomUUID(), shipping = 500, buyer = customer) {
  const { rows } = await db.query("select public.reserve_checkout($1::uuid[], $2::jsonb, $3, $4) as placed", [ids, buyer, shipping, token])
  return rows[0].placed
}

async function event(order, code, payment = randomUUID(), amount = order.total_lkr) {
  const { rows } = await db.query("select public.apply_merchant_payment($1, $2, $3, $4, 'sandbox', '000000') as accepted", [order.id, amount, payment, code])
  return rows[0].accepted
}

async function status(table, id) {
  const { rows } = await db.query("select status from public." + table + " where id = $1", [id])
  return rows[0].status
}

test("runtime checkout uses RLS and cannot write receipts, change totals or alter schema", async () => {
  const product = await stone()
  await db.exec("set role vault_store_runtime")
  try {
    assert.equal((await db.query("select row_security_active('public.orders') as active")).rows[0].active, true)
    const order = await reserve([product.id])
    assert.equal(await event(order, "2"), true)
    for (const sql of ["update public.orders set total_lkr = 0", "delete from public.payment_events",
      "select * from public.rate_limits", "alter table public.products disable row level security"]) {
      await assert.rejects(db.exec(sql), /permission denied|must be owner/)
    }
  } finally {
    await db.exec("reset role")
  }
})

test("sandbox order pages use the runtime role and return only test orders and display fields", async () => {
  const product = await stone()
  const otherProduct = await stone()
  const sandbox = await reserve([product.id], undefined, 500, {
    ...customer, address: "15 Example Road", address_line2: "Apartment 4B", province: "Western", postal_code: "01200",
  })
  await event(sandbox, "2")
  const live = await reserve([otherProduct.id], undefined, 500, { ...customer, payment_mode: "live" })
  await db.exec("set role vault_store_runtime")
  try {
    const [order] = await listSandboxOrders(db, 0, 1)
    assert.equal(order.id, sandbox.id)
    assert.equal(order.status, "paid")
    assert.equal(order.customer.postal_code, "01200")
    assert.equal(order.customer.address_line2, "Apartment 4B")
    assert.deepEqual(order.order_items, [{ name: product.name, price_lkr: product.price_lkr }])
    assert.equal("public_token" in order, false)
    assert.equal("payment_merchant" in order.customer, false)
    assert.ok((await listSandboxOrders(db, 0, 21)).every((item) => item.id !== live.id))
    assert.ok((await listSandboxOrders(db, 1, 21)).every((item) => item.id !== sandbox.id))
    await assert.rejects(listSandboxOrders(db, 0, 22), /Invalid order page/)
  } finally {
    await db.exec("reset role")
  }
})

test("filter settings preserve listings and enforce valid options", async () => {
  const product = await stone({ cut: "Marquise", collections: ["estate-stones"] })
  await db.exec("insert into public.shop_filter_settings (filter_key, value, label) values ('cut','marquise','Marquise'), ('collection','estate-stones','Estate stones'), ('price','','')")
  await db.exec("update public.shop_filter_settings set is_visible = false where filter_key = 'price' or value = 'marquise'")
  await assert.rejects(db.exec("insert into public.shop_filter_settings (filter_key,value,label) values ('price','5','Five')"), /check constraint/)
  const settings = await db.query("select value, is_visible from public.shop_filter_settings order by value")
  assert.deepEqual(settings.rows, [
    { value: "", is_visible: false }, { value: "estate-stones", is_visible: true }, { value: "marquise", is_visible: false },
  ])
  assert.deepEqual((await db.query("select id from public.products where id = $1", [product.id])).rows, [{ id: product.id }])
})

test("a role without grants cannot read or mutate store records or call restricted functions", async () => {
  const live = await stone()
  const user = randomUUID()
  await db.query("insert into public.admin_users (id,email,password_hash) values ($1,$2,$3)", [user, "admin@example.test", "test-hash"])
  await db.query("insert into public.inbox (kind,email,payload) values ('contact',$1,$2)", [customer.email, { name: "Example" }])
  const order = await reserve([live.id])
  await db.exec("set role store_guest")
  try {
    for (const table of ["products", "gem_categories", "shop_filter_settings", "admin_users", "admin_sessions",
      "inbox", "orders", "order_items", "stock_holds", "payment_events", "rate_limits"]) {
      await assert.rejects(db.query("select * from public." + table), /permission denied/)
    }
    await assert.rejects(db.query("update public.products set price_lkr = 1 where id = $1", [live.id]), /permission denied/)
    await assert.rejects(reserve([live.id]), /permission denied/)
    await assert.rejects(event(order, "2"), /permission denied/)
  } finally {
    await db.exec("reset role")
  }
  assert.equal((await db.query("update public.inbox set read_at = now() where read_at is null returning id")).rows.length, 1)
  assert.equal(await event(order, "2"), true)
  const shipped = await db.query("update public.orders set status = 'shipped', shipped_at = now() where id = $1 and status = 'paid' returning status", [order.id])
  assert.deepEqual(shipped.rows, [{ status: "shipped" }])
})

test("prices come from the catalogue and only available live stones can be held", async () => {
  const first = await stone({ price_lkr: 250000 })
  const second = await stone({ price_lkr: 120000 })
  const demo = await stone({ is_sample: true })
  const draft = await stone({ is_published: false })
  const token = randomUUID()
  await assert.rejects(reserve([first.id, first.id]), /stones are unavailable/)
  await assert.rejects(reserve([first.id, draft.id]), /stones are unavailable/)
  await assert.rejects(reserve([first.id, demo.id]), /stones are unavailable/)
  assert.equal(await status("products", first.id), "available")
  const order = await reserve([first.id, second.id], token, 1000)
  assert.equal(order.total_lkr, 371000)
  assert.equal(order.public_token, token)
  assert.equal(await status("products", first.id), "reserved")
  assert.equal((await reserve([second.id, first.id], token, 1000)).id, order.id)
  await assert.rejects(reserve([first.id], token, 1000), /attempt already used/)
  await assert.rejects(reserve([first.id, second.id], token, 1000, { first_name: "Other" }), /attempt already used/)
  await assert.rejects(reserve([first.id]), /stones are unavailable/)
})

test("an unavailable published stone cannot be reserved until restored", async () => {
  const product = await stone({ status: "unavailable" })
  await assert.rejects(reserve([product.id]), /stones are unavailable/)
  await db.query("update public.products set status = 'available' where id = $1", [product.id])
  assert.ok(await reserve([product.id]))
  assert.equal(await status("products", product.id), "reserved")
})

test("USD prices use the supplied reference rate and fall back to LKR", () => {
  assert.match(formatPrice(168000, "USD", 320), /^USD\s+525$/)
  assert.match(formatPrice(168000, "USD"), /^LKR\s+168,000$/)
  assert.match(formatPrice(168000, "LKR", 320), /^LKR\s+168,000$/)
})

test("deleting listings preserves order history while preventing checkout", async () => {
  await db.exec("insert into public.gem_categories (slug,name) values ('aquamarine','Aquamarine')")
  const product = await stone({ gem_type: "aquamarine" })
  const order = await reserve([product.id])
  await assert.rejects(db.query("update public.products set archived_at = now(), is_published = false where id = $1", [product.id]), /archived_products_are_unpublished/)
  assert.equal(await event(order, "-1"), true)
  await db.query("update public.products set archived_at = now(), is_published = false where id = $1", [product.id])
  await assert.rejects(reserve([product.id]), /stones are unavailable/)
  assert.deepEqual((await db.query("select product_id from public.order_items where order_id = $1", [order.id])).rows, [{ product_id: product.id }])
  await db.exec("update public.gem_categories set name = 'Blue Beryl' where slug = 'aquamarine'")
  await assert.rejects(db.exec("delete from public.gem_categories where slug = 'aquamarine'"), /foreign key constraint/)
})

test("hidden gem types cannot be bought", async () => {
  const product = await stone({ gem_type: "garnet" })
  await db.exec("insert into public.gem_categories (slug,name) values ('test-gem','Test gem')")
  await db.exec("update public.gem_categories set is_visible = false where slug = 'garnet'")
  await assert.rejects(reserve([product.id]), /stones are unavailable/)
  assert.equal(await status("products", product.id), "available")
  await db.exec("update public.gem_categories set is_visible = true where slug = 'garnet'")
  assert.ok(await reserve([product.id]))
})

test("product photos use a restricted Cloudinary delivery path", async () => {
  const photo = "https://res.cloudinary.com/vault-fixture/image/upload/v1/vault-and-vein/products/" + randomUUID() + ".png"
  const product = await stone({ image_url: photo })
  assert.equal(product.image_url, photo)
  assert.deepEqual(product.gallery_urls, [])
  const extra = photo.replace(/[^/]+$/, randomUUID() + ".png")
  const { rows } = await db.query("update public.products set gallery_urls = $1 where id = $2 returning gallery_urls", [[extra], product.id])
  assert.deepEqual(rows[0].gallery_urls, [extra])
  for (const invalid of [[photo], [extra, extra], [null], ["https://example.test/extra.png"]]) {
    await assert.rejects(db.query("update public.products set gallery_urls = $1 where id = $2", [invalid, product.id]), /products_gallery_check/)
  }
  assert.match(productPhotoUrl(photo, 180), /\/c_limit,w_180,f_auto,q_auto\/v1\//)
  for (const invalid of [photo + "?other=1", photo.replace("res.cloudinary.com", "example.test"), photo.replace(/\.png$/, ".svg")]) {
    assert.equal(productPhotoUrl(invalid, 180), null)
    await assert.rejects(stone({ image_url: invalid }), /products_image_url_check/)
  }
})

test("paid, pending, duplicate and chargeback notifications preserve inventory", async () => {
  const product = await stone()
  const order = await reserve([product.id])
  const payment = randomUUID()
  assert.equal(await event(order, "2", payment, 10), false)
  assert.equal(await status("orders", order.id), "pending")
  assert.equal(await event(order, "0", payment), true)
  assert.equal(await event(order, "2", payment), true)
  assert.equal(await event(order, "2", payment), true)
  assert.equal(await event(order, "2", randomUUID()), true)
  assert.equal(await event(order, "-1", payment), true)
  assert.equal(await status("orders", order.id), "paid")
  assert.equal(await status("products", product.id), "sold")
  assert.equal((await db.query("select count(*)::int as n from public.payment_events where order_id = $1 and status_code = '2'", [order.id])).rows[0].n, 1)
  assert.equal(await event(order, "-3", payment), true)
  assert.equal(await status("orders", order.id), "review")
  assert.equal(await status("products", product.id), "sold")
})

test("expiry and unsuccessful payment release only their own stock holds", async () => {
  const product = await stone()
  const old = await reserve([product.id])
  await db.query("update public.orders set expires_at = now() - interval '1 minute' where id = $1", [old.id])
  const current = await reserve([product.id])
  assert.equal(await status("orders", old.id), "expired")
  assert.equal(await event(old, "-1"), true)
  assert.equal(await event(old, "2"), true)
  assert.equal(await status("orders", old.id), "review")
  assert.equal(await status("products", product.id), "reserved")
  assert.equal(await event(current, "-2"), true)
  assert.equal(await status("orders", current.id), "failed")
  assert.equal(await status("products", product.id), "available")
  const newOrder = await reserve([product.id])
  assert.equal(await event(newOrder, "-1"), true)
  assert.equal(await status("orders", newOrder.id), "cancelled")
  assert.equal(await status("products", product.id), "available")
})

test("two checkout attempts cannot reserve the same stone", async () => {
  const product = await stone()
  const attempts = await Promise.allSettled([reserve([product.id]), reserve([product.id])])
  assert.equal(attempts.filter(({ status }) => status === "fulfilled").length, 1)
  assert.match(attempts.find(({ status }) => status === "rejected").reason.message, /stones are unavailable/)
})

test("message and checkout rate limit counters reset after their window", async () => {
  const key = randomUUID()
  const hit = async () => (await db.query("select public.consume_rate_limit($1, 2, 600) as ok", [key])).rows[0].ok
  assert.equal(await hit(), true)
  assert.equal(await hit(), true)
  assert.equal(await hit(), false)
  await db.query("update public.rate_limits set window_start = now() - interval '11 minutes' where key = $1", [key])
  assert.equal(await hit(), true)
})

test("PayHere signs exact LKR totals and rejects altered, unsigned and repeated fields", () => {
  const merchant = "000000"
  const secret = "test-secret"
  const id = "7a13082e-18aa-4a07-8300-8d617943aef3"
  const amount = asPayHereAmount(125000)
  assert.equal(amount, "125000.00")
  const md5 = (value) => createHash("md5").update(value).digest("hex").toUpperCase()
  assert.equal(checkoutHash(merchant, secret, id, amount), md5(merchant + id + amount + "LKR" + md5(secret)))
  const signed = new URLSearchParams({
    merchant_id: merchant, order_id: id, payment_id: "payment_1", payhere_amount: amount, payhere_currency: "LKR",
    status_code: "2", md5sig: md5(merchant + id + amount + "LKR2" + md5(secret)),
  })
  assert.deepEqual(notification(signed, merchant, secret), { order: id, payment: "payment_1", amount: 125000, status: "2" })
  for (const [field, value] of [["status_code", "-2"], ["payhere_amount", "1.00"], ["payhere_currency", "USD"], ["md5sig", "bad"], ["order_id", randomUUID()]]) {
    const changed = new URLSearchParams(signed)
    changed.set(field, value)
    assert.equal(notification(changed, merchant, secret), null)
  }
  signed.append("status_code", "2")
  assert.equal(notification(signed, merchant, secret), null)
})

test("admin validates editable listing values before database writes", () => {
  assert.equal(productInput.safeParse(mint).success, true)
  assert.equal(productInput.safeParse({ ...mint, slug: "--broken" }).success, false)
  assert.equal(productInput.safeParse({ ...mint, carat: "2.145" }).success, false)
  assert.equal(productInput.safeParse({ ...mint, price_lkr: 0 }).success, false)
  assert.equal(productInput.safeParse({ ...mint, status: "unavailable" }).success, true)
  assert.equal(productInput.safeParse({ ...mint, status: "reserved" }).success, false)
  assert.equal(productInput.safeParse({ ...mint, collections: ["Invalid collection"] }).success, false)
  assert.equal(productInput.safeParse({ ...mint, cut: "Marquise", collections: ["estate-stones"] }).success, true)
})

test("verified payment queues one itemized receipt and isolates sender and merchant privileges", async () => {
  const { deliverNext, receiptMessage } = await import("../workers/receipts/index.mjs")
  const { default: nodemailer } = await import("nodemailer")
  const product = await stone()
  const order = await reserve([product.id])
  const count = async () => (await db.query("select count(*)::int as n from public.payment_receipts where order_id=$1",[order.id])).rows[0].n
  for (const [mode, merchant] of [["live","000000"],["sandbox","different"]]) {
    const result = await db.query("select public.apply_merchant_payment($1,$2,'reference','2',$3,$4) as ok",
      [order.id,order.total_lkr,mode,merchant])
    assert.equal(result.rows[0].ok,false)
  }
  await event(order, "0")
  assert.equal(await count(),0)
  await event(order, "2")
  await event(order, "2")
  assert.equal(await count(),1)
  await db.query("update public.payment_receipts set next_attempt=now()+interval '1 day' where order_id<>$1",[order.id])
  await db.exec("set role vault_receipt_sender")
  const env = { RECEIPT_FROM: "shop@example.test", RECEIPT_SANDBOX_TO: "sink@example.test" }
  try {
    await assert.rejects(db.query("select customer from public.orders"), /permission denied/)
    await assert.rejects(deliverNext(db,{ sendMail: async () => { throw new Error("offline") } },env), /offline/)
    assert.equal(await deliverNext(db,{},env),false)
  } finally { await db.exec("reset role") }
  await db.query("update public.payment_receipts set next_attempt=now() where order_id=$1",[order.id])
  const mail = nodemailer.createTransport({streamTransport:true,buffer:true})
  await db.exec("set role vault_receipt_sender")
  try {
    await deliverNext(db,{sendMail: async message => {
      const result = await mail.sendMail(message)
      assert.deepEqual(result.envelope.to,[customer.email])
      assert.match(message.text,/Mint Stone/)
      assert.ok(message.text.includes(order.id))
      assert.match(message.text,/125,500/)
      assert.equal(await deliverNext(db,mail,env),false)
    }},env)
    assert.equal(await deliverNext(db,mail,env),false)
  } finally { await db.exec("reset role") }
  const live = {order:order.id,email:customer.email,mode:"live",paidAt:new Date(),items:[],total:0,shipping:0}
  assert.equal(receiptMessage(live,env).to.address, customer.email)
  assert.throws(()=>receiptMessage({...live,email:"a@example.test,b@example.test"},env))
})

test("Nodemailer submits a live-mode fixture receipt to exactly the checkout mailbox over local SMTP", async () => {
  const { createServer } = await import("node:net")
  const { once } = await import("node:events")
  const { default: nodemailer } = await import("nodemailer")
  const { receiptMessage } = await import("../workers/receipts/index.mjs")
  const recipients = []
  let body = ""
  const server = createServer(socket => {
    socket.setEncoding("utf8")
    socket.write("220 localhost fixture\r\n")
    let pending = "", data = false
    socket.on("data", chunk => {
      pending += chunk
      while (pending.includes("\r\n")) {
        const end = pending.indexOf("\r\n")
        const line = pending.slice(0, end)
        pending = pending.slice(end + 2)
        if (data && line !== ".") { body += line + "\n"; continue }
        if (data) data = false
        else if (line === "DATA") { data = true; socket.write("354 send message\r\n"); continue }
        else if (line.startsWith("RCPT TO:")) recipients.push(line.slice(8))
        else if (line === "QUIT") { socket.end("221 bye\r\n"); return }
        socket.write("250 OK\r\n")
      }
    })
  })
  server.listen(0,"127.0.0.1")
  await once(server,"listening")
  const transport = nodemailer.createTransport({host:"127.0.0.1",port:server.address().port,secure:false})
  try {
    const receipt = {order:randomUUID(),mode:"live",email:customer.email,paidAt:new Date(),items:[],total:500,shipping:500}
    await transport.sendMail(receiptMessage(receipt,{RECEIPT_FROM:"shop@example.test"}))
    assert.deepEqual(recipients,["<" + customer.email + ">"])
    assert.ok(body.includes(receipt.order))
    assert.match(body,/Subject: Vault & Vein payment receipt/)
    assert.match(body,/Content-Type: multipart\/alternative/)
    assert.match(body,/Content-Type: text\/html/)
  } finally {
    transport.close()
    await new Promise(resolve => server.close(resolve))
  }
})

test("Cloudflare Email Sending receives only the intended receipt recipient and body", async () => {
  const { createReceiptTransport, receiptMessage } = await import("../workers/receipts/index.mjs")
  const sent = []
  const env = {
    RECEIPT_FROM: "smtp@example.test",
    RECEIPT_EMAIL_FROM: "orders@example.test",
    RECEIPT_SANDBOX_TO: "sink@example.test",
    RECEIPT_EMAIL: { send: async message => sent.push(message) },
  }
  const mail = createReceiptTransport(env)
  const order = randomUUID()
  const receipt = { order, email: customer.email, paidAt: new Date(),
    items: [{ name: 'Sapphire & <Gold> "Oval"', price: 900 }], total: 1000, shipping: 100 }
  await mail.sendMail(receiptMessage({ ...receipt, mode: "sandbox" }, env))
  await mail.sendMail(receiptMessage({ ...receipt, mode: "live" }, env))
  assert.deepEqual(sent.map(message => message.to), [customer.email, customer.email])
  assert.deepEqual(sent[0].from, { name: "Vault & Vein", email: "orders@example.test" })
  assert.deepEqual(Object.keys(sent[0]).sort(), ["from", "html", "subject", "text", "to"])
  assert.match(sent[0].subject, /^\[Sandbox\]/)
  assert.ok(sent[0].text.includes(order))
  assert.match(sent[0].html, /Test payment receipt/)
  assert.match(sent[1].html, /Sapphire &amp; &lt;Gold&gt; &quot;Oval&quot;/)
  assert.match(sent[1].html, /Total paid/)
  assert.match(sent[1].html, /1,000\.00/)
  assert.doesNotMatch(sent[1].html, /Test payment receipt|<Gold>/)
})
