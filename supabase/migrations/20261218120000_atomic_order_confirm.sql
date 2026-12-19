-- Confirm an order, validate stock and deduct inventory in one database
-- transaction. Replaces the application-side flow that read the status,
-- checked stock and deducted each product in separate round trips, which let a
-- double tap deduct stock twice and silently accepted partial deductions.
--
-- Rules (same as close_order_session_atomic and the POS cart):
-- * Direct products and package components both require enough stock.
-- * Any shortfall rejects the whole confirmation; nothing is deducted.
-- * A second call for an already-confirmed order changes nothing and returns
--   already_confirmed = true, so retries and double taps are harmless.

create or replace function public.confirm_order_atomic(
  p_order_id uuid,
  p_performed_by uuid default null
)
returns jsonb
language plpgsql
security invoker
set search_path = 'public'
as $$
declare
  v_session_id uuid;
  v_order public.orders%rowtype;
  v_performed_by uuid;
  v_product_ids uuid[];
  v_quantities numeric[];
  v_found integer;
  v_insufficient text;
  v_adjusted_products integer := 0;
begin
  -- Take the tab lock first, in the same order as close_order_session_atomic
  -- (session -> products -> orders), so confirming while the tab is being
  -- paid waits instead of deadlocking.
  select session_id into v_session_id
  from public.orders
  where id = p_order_id;

  if v_session_id is not null then
    perform 1
    from public.order_sessions
    where id = v_session_id
    for no key update;
  end if;

  -- Serialize confirm attempts for this order. A concurrent retry waits here,
  -- then sees the committed status and returns without deducting again.
  select *
  into v_order
  from public.orders
  where id = p_order_id
  for update;

  if not found then
    raise exception using errcode = 'P0002', message = 'Order not found';
  end if;

  if v_order.status = 'confirmed'::public.order_status then
    return jsonb_build_object(
      'success', true,
      'already_confirmed', true,
      'order_id', v_order.id,
      'status', v_order.status,
      'stock_products_adjusted', 0
    );
  end if;

  if v_order.status not in ('draft'::public.order_status, 'pending'::public.order_status) then
    raise exception using errcode = '22023',
      message = format('Cannot confirm order with status: %s', v_order.status);
  end if;

  v_performed_by := coalesce(p_performed_by, v_order.cashier_id);
  if v_performed_by is null then
    raise exception using errcode = '22023',
      message = 'Valid user ID required for stock deduction';
  end if;

  -- Total requirement per product: direct items plus package components.
  select
    coalesce(array_agg(product_id order by product_id), '{}'),
    coalesce(array_agg(required_quantity order by product_id), '{}')
  into v_product_ids, v_quantities
  from (
    select product_id, sum(required_quantity) as required_quantity
    from (
      select oi.product_id, sum(oi.quantity)::numeric as required_quantity
      from public.order_items oi
      where oi.order_id = p_order_id
        and oi.product_id is not null
      group by oi.product_id

      union all

      select pi.product_id, sum(oi.quantity * pi.quantity)::numeric as required_quantity
      from public.order_items oi
      join public.package_items pi on pi.package_id = oi.package_id
      where oi.order_id = p_order_id
        and oi.product_id is null
        and oi.package_id is not null
        and pi.product_id is not null
      group by pi.product_id
    ) raw_requirements
    group by product_id
  ) requirements;

  if cardinality(v_product_ids) > 0 then
    -- Lock every affected product in a stable order before validating.
    select count(*)::integer
    into v_found
    from (
      select p.id
      from public.products p
      where p.id = any(v_product_ids)
      order by p.id
      for update
    ) locked_products;

    if v_found <> cardinality(v_product_ids) then
      raise exception using errcode = 'P0002',
        message = 'Product not found for one or more order items';
    end if;

    select string_agg(
      format('%s (available %s, required %s)', p.name, coalesce(p.current_stock, 0), r.required_quantity),
      ', '
      order by p.name
    )
    into v_insufficient
    from unnest(v_product_ids, v_quantities) as r(product_id, required_quantity)
    join public.products p on p.id = r.product_id
    where coalesce(p.current_stock, 0) < r.required_quantity;

    if v_insufficient is not null then
      raise exception using errcode = '22023',
        message = 'Insufficient stock to confirm order: ' || v_insufficient;
    end if;

    -- Each product is updated once and gets one audit movement.
    with requirements as (
      select * from unnest(v_product_ids, v_quantities) as r(product_id, required_quantity)
    ), updated_products as (
      update public.products p
      set current_stock = coalesce(p.current_stock, 0) - requirements.required_quantity,
          updated_at = now()
      from requirements
      where p.id = requirements.product_id
      returning
        p.id as product_id,
        requirements.required_quantity,
        p.current_stock + requirements.required_quantity as quantity_before,
        p.current_stock as quantity_after
    ), inserted_movements as (
      insert into public.inventory_movements (
        product_id,
        movement_type,
        reason,
        quantity_change,
        quantity_before,
        quantity_after,
        order_id,
        reference_number,
        performed_by,
        notes
      )
      select
        product_id,
        'sale'::public.adjustment_type,
        'sale_deduction'::public.adjustment_reason,
        -required_quantity,
        quantity_before,
        quantity_after,
        p_order_id,
        v_order.order_number,
        v_performed_by,
        format('Auto deduction for order %s', p_order_id)
      from updated_products
      returning id
    )
    select count(*)::integer into v_adjusted_products from inserted_movements;
  end if;

  update public.orders
  set status = 'confirmed'::public.order_status,
      updated_at = now()
  where id = p_order_id;

  return jsonb_build_object(
    'success', true,
    'already_confirmed', false,
    'order_id', p_order_id,
    'status', 'confirmed',
    'stock_products_adjusted', v_adjusted_products
  );
end;
$$;

comment on function public.confirm_order_atomic(uuid, uuid)
is 'Atomically and idempotently confirms an order: validates and deducts stock for products and package components, logs movements, and sets status to confirmed.';

revoke all on function public.confirm_order_atomic(uuid, uuid) from public;
revoke all on function public.confirm_order_atomic(uuid, uuid) from anon;
revoke all on function public.confirm_order_atomic(uuid, uuid) from authenticated;
grant execute on function public.confirm_order_atomic(uuid, uuid) to service_role;
