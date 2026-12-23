-- The bank access token is for the server only. Signed-in users keep reading every other column of their own rows.
-- The API routes read and write the token with the service role. Run this after that code is live.
REVOKE SELECT ON public.plaid_items FROM PUBLIC, anon, authenticated;
GRANT SELECT (
  id, user_id, plaid_item_id, institution_id, institution_name, products, available_products, billed_products,
  transactions_cursor, status, error_code, error_message, last_synced_at, created_at, updated_at
) ON public.plaid_items TO authenticated;
