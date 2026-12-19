# Atomic order confirmation

Sending an order to the kitchen ("confirm") now runs as one database
transaction: `confirm_order_atomic` in
`supabase/migrations/20261218120000_atomic_order_confirm.sql`.

## What changed

- **One step instead of many.** The function locks the order, adds up stock
  needed for products and package components, checks it, deducts it, writes one
  inventory movement per product and sets the order to `confirmed`. Before, this
  took about three database calls per product, one after another.
- **Double taps and retries are harmless.** A second confirm of the same order
  returns `already_confirmed` and changes nothing: no second deduction, no
  duplicate kitchen tickets.
- **All or nothing.** Any shortfall rejects the confirmation with the product
  names (`Insufficient stock to confirm order: Beer (available 1, required 2)`)
  and nothing is deducted. Package components are now checked too; before, a
  short component was skipped silently. This matches the POS cart and tab
  close, which already require stock for every item and package component.
- **Paid POS orders no longer hide failures.** `POST /api/orders` with a
  payment method used to report success even when the order never reached the
  kitchen. Now a failed confirmation returns the error, the unpaid order is
  voided and its table freed. If the order is confirmed but the kitchen tickets
  could not be created, the response carries `kitchen_routed: false` and the
  screen shows a warning.
- **Order creation reads in parallel.** Stock, customer, table, products,
  packages and happy hours are each loaded once per order, at the same time,
  instead of several queries per item.

## Deploying

Apply the migration **before** the code goes live. Production deploys on merge
to `main`, and without the function every confirm fails with
"Atomic order confirmation is not installed" (HTTP 503).

1. Run the migration on the Supabase project (SQL editor or `supabase db push`).
2. Check it exists:
   `select proname from pg_proc where proname = 'confirm_order_atomic';`
3. Merge and deploy.

The function only runs as `service_role` (the server's admin client).

## Tests

- `npm run test:orders`: confirm, POS payment, order creation, stock
  validation and pricing, with mocked database calls.
- The SQL function was also run against a real Postgres engine (PGlite) with a
  minimal schema, covering deduction, retries, shortfalls, package components,
  statuses, missing data and permissions.
