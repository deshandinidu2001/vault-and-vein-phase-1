import nodemailer from "nodemailer"
import pg from "pg"
import { z } from "zod"

const mailbox = z.email().max(254)
const amount = new Intl.NumberFormat("en-LK", { style: "currency", currency: "LKR" })
const transportErrorCodes = new Set([
  "EAUTH", "ECONNECTION", "ECONNREFUSED", "ECONNRESET", "EENVELOPE", "EMESSAGE", "ESOCKET", "ETIMEDOUT", "ETLS", "EDNS",
  "E_RECIPIENT_NOT_ALLOWED", "E_SENDER_NOT_VERIFIED", "E_RATE_LIMITED", "E_FIELD_MISSING",
])

export function receiptMessage(receipt, env) {
  const sender = mailbox.parse(env.RECEIPT_FROM)
  const sandbox = receipt.mode === "sandbox"
  if (!sandbox && receipt.mode !== "live") throw new Error("Unknown payment environment")
  const recipient = mailbox.parse(sandbox ? env.RECEIPT_SANDBOX_TO : receipt.email)
  return {
    from: { name: "Vault & Vein", address: sender },
    to: { name: "", address: recipient },
    messageId: "<receipt-" + receipt.order + "@" + sender.split("@")[1] + ">",
    subject: (sandbox ? "[Sandbox] " : "") + "Vault & Vein payment receipt",
    text: [
      sandbox ? "Test payment receipt" : "Thank you for your payment.",
      "Order " + receipt.order,
      "Paid " + new Date(receipt.paidAt).toISOString(), "",
      ...receipt.items.map(item => item.name.replace(/[\r\n]/g, " ") + " — " + amount.format(item.price)),
      "Shipping — " + amount.format(receipt.shipping),
      "Total paid — " + amount.format(receipt.total),
    ].join("\n"),
    disableFileAccess: true, disableUrlAccess: true,
  }
}

export async function deliverNext(db, mail, env) {
  const { rows } = await db.query("select public.claim_payment_receipt() as receipt")
  const receipt = rows[0].receipt
  if (!receipt) return false
  let sent = false
  try {
    await mail.sendMail(receiptMessage(receipt, env))
    sent = true
  } catch (error) {
    const code = error?.code
    const responseCode = error?.responseCode
    // Do not log provider messages, envelopes, or raw exception details.
    console.error("Receipt email could not be sent", {
      code: transportErrorCodes.has(code) ? code : "UNKNOWN",
      responseCode: Number.isInteger(responseCode) && responseCode >= 400 && responseCode <= 599 ? responseCode : undefined,
      certificateError: /certificate|hostname mismatch/i.test(error?.message ?? ""),
    })
    throw error
  } finally {
    await db.query("select public.finish_payment_receipt($1,$2,$3)", [receipt.order, receipt.lease, sent])
  }
  return true
}

export function createReceiptTransport(env) {
  if (env.RECEIPT_EMAIL) {
    return {
      sendMail: ({ from, to, subject, text }) => env.RECEIPT_EMAIL.send({
        from: { name: from.name, email: from.address },
        to: to.address,
        subject,
        text,
      }),
    }
  }
  if (!env.SMTP_HOST || !env.SMTP_USER || !env.SMTP_PASSWORD) {
    throw new Error("Receipt SMTP configuration is incomplete")
  }
  const port = env.SMTP_PORT ?? "465"
  if (port !== "465" && port !== "587") throw new Error("Receipt SMTP port must be 465 or 587")
  return nodemailer.createTransport({
    host: env.SMTP_HOST, port: Number(port), secure: port === "465", requireTLS: port === "587",
    auth: { user: env.SMTP_USER, pass: env.SMTP_PASSWORD },
    tls: { minVersion: "TLSv1.2", rejectUnauthorized: true },
    connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 20000,
  })
}

const receiptWorker = {
  async scheduled(controller, env) {
    if (!env.RECEIPT_DATABASE_URL) {
      throw new Error("Receipt sender configuration is incomplete")
    }
    const url = new URL(env.RECEIPT_DATABASE_URL)
    if (!["postgresql:", "postgres:"].includes(url.protocol) || url.searchParams.get("sslmode") !== "verify-full") {
      throw new Error("Receipt database connection requires sslmode=verify-full")
    }
    const db = new pg.Client({ connectionString: url.href, connectionTimeoutMillis: 8000 })
    mailbox.parse(env.RECEIPT_FROM)
    const mail = createReceiptTransport(env)
    try {
      await db.connect()
      for (let count = 0; count < 10; count++) {
        if (!await deliverNext(db, mail, env)) break
      }
    } catch {
      // Transport exceptions can include addresses and provider responses.
      throw new Error("Receipt dispatch failed. Check sender configuration and pending jobs.")
    } finally {
      mail.close?.()
      await db.end()
    }
  },
}

export default receiptWorker
