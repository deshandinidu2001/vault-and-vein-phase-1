begin;
set local lock_timeout = '5s';

create table public.payment_receipts (
  order_id uuid primary key references public.orders(id),
  attempts integer not null default 0,
  next_attempt timestamptz not null default now(),
  lease uuid,
  sent_at timestamptz
);
alter table public.payment_receipts enable row level security;
create index payment_receipts_pending on public.payment_receipts(next_attempt)
  where sent_at is null;

create function public.queue_paid_receipt() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.payment_receipts(order_id) values(new.id) on conflict do nothing;
  return new;
end;
$$;
revoke all on function public.queue_paid_receipt() from public;
create trigger on_order_paid after update of status on public.orders
for each row when (old.status = 'pending' and new.status = 'paid')
execute function public.queue_paid_receipt();

create function public.apply_merchant_payment(p_order uuid, p_amount numeric, p_payment text,
  p_status text, p_mode text, p_merchant text) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.orders where id=p_order
    and customer->>'payment_mode'=p_mode and customer->>'payment_merchant'=p_merchant) then
    return false;
  end if;
  return public.apply_payment(p_order,p_amount,p_payment,p_status);
end;
$$;
revoke all on function public.apply_merchant_payment(uuid,numeric,text,text,text,text) from public;
grant execute on function public.apply_merchant_payment(uuid,numeric,text,text,text,text) to vault_store_runtime;
revoke execute on function public.apply_payment(uuid,numeric,text,text) from vault_store_runtime;

create role vault_receipt_sender nologin;
grant usage on schema public to vault_receipt_sender;
create function public.claim_payment_receipt() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  payload jsonb;
begin
  with candidate as (
    select r.order_id from public.payment_receipts r join public.orders o on o.id=r.order_id
    where r.sent_at is null and r.next_attempt <= now() and o.status in ('paid','shipped')
    order by r.next_attempt limit 1 for update of r skip locked
  ), claimed as (
    update public.payment_receipts r set lease=gen_random_uuid(), attempts=attempts+1,
      next_attempt=now()+interval '5 minutes'
    from candidate c where c.order_id=r.order_id returning r.order_id,r.lease
  )
  select jsonb_build_object('order',o.id,'lease',c.lease,'email',o.customer->>'email',
    'mode',o.customer->>'payment_mode','paidAt',o.paid_at,'total',o.total_lkr,'shipping',o.shipping_lkr,
    'items',(select jsonb_agg(jsonb_build_object('name',i.name,'price',i.price_lkr) order by i.product_id)
      from public.order_items i where i.order_id=o.id))
    into payload from claimed c join public.orders o on o.id=c.order_id;
  return payload;
end;
$$;

create function public.finish_payment_receipt(p_order uuid,p_lease uuid,p_sent boolean)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  update public.payment_receipts set lease=null,
    sent_at=case when p_sent then now() else null end,
    next_attempt=now()+interval '1 minute' * (1 << least(attempts,8))
    where order_id=p_order and lease=p_lease and sent_at is null;
  return found;
end;
$$;
revoke all on function public.claim_payment_receipt(),public.finish_payment_receipt(uuid,uuid,boolean) from public;
grant execute on function public.claim_payment_receipt(),public.finish_payment_receipt(uuid,uuid,boolean) to vault_receipt_sender;
commit;
