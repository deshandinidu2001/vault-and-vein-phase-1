const amount = new Intl.NumberFormat("en-LK", { style: "currency", currency: "LKR" })
const date = new Intl.DateTimeFormat("en-LK", {
  dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Colombo",
})
const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }

function escapeHtml(value) {
  return value.replace(/[&<>"']/g, character => entities[character])
}

export function receiptContent(receipt, sandbox) {
  const heading = sandbox ? "Test payment receipt" : "Payment receipt"
  const intro = sandbox ? "PayHere recorded a sandbox payment. No money was charged." : "Thank you for shopping with Vault & Vein. We’ve received your payment."
  const paid = date.format(new Date(receipt.paidAt)) + " (Sri Lanka time)"
  const lines = [
    ...receipt.items.map(item => [item.name.replace(/[\r\n]/g, " "), amount.format(item.price)]),
    ["Shipping", amount.format(receipt.shipping)],
  ]
  const total = amount.format(receipt.total)
  const rows = lines.map(([label, price]) => `<tr>
    <td style="padding:12px 8px 12px 0;border-bottom:1px solid #e6e0d7;overflow-wrap:anywhere">${escapeHtml(label)}</td>
    <td align="right" style="padding:12px 0;border-bottom:1px solid #e6e0d7">${escapeHtml(price)}</td>
  </tr>`).join("")

  return {
    text: ["Vault & Vein", heading, "", intro, "", "Order " + receipt.order, "Paid " + paid, "",
      ...lines.map(([label, price]) => label + " — " + price),
      "Total paid — " + total, "", "Questions about your order? https://vaultvein.com/contact"].join("\n"),
    html: `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;background:#f5f1ea;color:#19283c;font-family:Arial,sans-serif">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f5f1ea">
    <tr><td align="center" style="padding:24px 12px">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;background:#ffffff;border:1px solid #e6e0d7">
        <tr><td style="background:#19283c;border-bottom:3px solid #b9975c;padding:21px 24px;color:#ffffff;font:24px Georgia,serif">Vault &amp; Vein</td></tr>
        <tr><td style="padding:24px;font-size:15px;line-height:1.55">
          <h1 style="margin:0 0 8px;font:30px Georgia,serif">${heading}</h1>
          <p style="margin:0 0 20px">${escapeHtml(intro)}</p>
          <p style="margin:0 0 18px;color:#4d5968;font-size:13px;overflow-wrap:anywhere"><strong>Order</strong> ${escapeHtml(receipt.order)}<br><strong>Payment received</strong> ${escapeHtml(paid)}</p>
          <table width="100%" cellspacing="0" cellpadding="0" style="font-size:14px">
            <thead><tr><th scope="col" align="left" style="padding:8px 0;border-bottom:1px solid #b9975c">Order summary</th><th scope="col" align="right" style="padding:8px 0;border-bottom:1px solid #b9975c">Amount</th></tr></thead>
            <tbody>${rows}</tbody>
            <tfoot><tr><th scope="row" align="left" style="padding:12px 8px;background:#f5f1ea">Total paid</th><td align="right" style="padding:12px 8px;background:#f5f1ea"><strong>${escapeHtml(total)}</strong></td></tr></tfoot>
          </table>
          <p style="margin:22px 0 0;font-size:13px">Questions about your order? <a href="https://vaultvein.com/contact" style="color:#304b65;text-decoration:underline">Contact Vault &amp; Vein</a>.</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`,
  }
}
