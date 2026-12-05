export async function listSandboxOrders(db, offset, limit) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= 200000
    || !Number.isSafeInteger(limit) || limit < 1 || limit > 21) {
    throw new Error("Invalid order page")
  }

  const { rows } = await db.query(`
    select o.id, o.total_lkr, o.shipping_lkr, o.created_at,
      case when o.status = 'pending' and o.expires_at <= now() then 'expired' else o.status end as status,
      jsonb_build_object(
        'first_name', o.customer->>'first_name', 'last_name', o.customer->>'last_name',
        'email', o.customer->>'email', 'phone', o.customer->>'phone',
        'address', o.customer->>'address', 'address_line2', o.customer->>'address_line2',
        'city', o.customer->>'city', 'province', o.customer->>'province',
        'postal_code', o.customer->>'postal_code'
      ) as customer,
      coalesce((
        select jsonb_agg(jsonb_build_object('name', i.name, 'price_lkr', i.price_lkr) order by i.product_id)
        from public.order_items i where i.order_id = o.id
      ), '[]'::jsonb) as order_items
    from public.orders o
    where o.customer->>'payment_mode' = 'sandbox'
    order by o.created_at desc, o.id asc
    limit $1 offset $2
  `, [limit, offset])
  return rows
}
