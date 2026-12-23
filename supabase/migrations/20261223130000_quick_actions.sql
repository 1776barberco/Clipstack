-- Keep the same split signature for clients which still offer splits on savings.
CREATE OR REPLACE FUNCTION public.split_income_entry(p_income_entry_id uuid, p_fixed_allocations jsonb)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE
  entry record;
BEGIN
  SELECT id, user_id, amount, account_id INTO entry FROM public.income_entries
  WHERE id = p_income_entry_id AND user_id = auth.uid() FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Income entry not found'; END IF;
  IF EXISTS (SELECT 1 FROM public.bank_accounts
             WHERE id = entry.account_id AND user_id = entry.user_id AND type = 'savings') THEN
    RETURN;
  END IF;

  DELETE FROM public.bucket_transactions WHERE user_id = entry.user_id AND income_entry_id = entry.id;
  PERFORM public.allocate_income_to_buckets(entry.user_id, entry.id, entry.amount, p_fixed_allocations);
END;
$$;

-- Compare the date shown to the user while holding the same lock as the withdrawal.
-- Older clients omit the date. Never pay an empty jar on their second request.
CREATE FUNCTION public.pay_recurring_jar(p_bucket_id uuid, p_user_id uuid, p_due_date date)
RETURNS date LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE
  current_due date;
BEGIN
  SELECT due_date INTO current_due FROM public.bucket_configs
  WHERE id = p_bucket_id AND user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Jar not found'; END IF;
  IF p_due_date IS NOT NULL AND current_due IS DISTINCT FROM p_due_date THEN
    RAISE EXCEPTION 'Jar due date has changed. Refresh before paying.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.bucket_balances
                 WHERE bucket_id = p_bucket_id AND user_id = p_user_id AND current_balance > 0) THEN
    RAISE EXCEPTION 'Jar has no funds to withdraw';
  END IF;
  RETURN public.advance_jar_due_date(p_bucket_id, p_user_id);
END;
$$;

-- Insights sends only the bill id. Resolve its jar inside the payment transaction.
CREATE FUNCTION public.pay_linked_bill(bill_id uuid, bill_user_id uuid, expense_bucket_id uuid, expense_description text)
RETURNS json LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE
  linked_jar uuid;
  bill_amount numeric;
BEGIN
  SELECT linked_bucket_id, amount INTO linked_jar, bill_amount FROM public.upcoming_bills
  WHERE id = bill_id AND user_id = bill_user_id AND status = 'pending' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Bill not found or already processed'; END IF;
  linked_jar := COALESCE(expense_bucket_id, linked_jar);
  IF linked_jar IS NOT NULL THEN
    -- Serialize with the jar card before checking the available balance.
    PERFORM id FROM public.bucket_configs WHERE id = linked_jar AND user_id = bill_user_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Jar not found'; END IF;
    IF expense_bucket_id IS NULL AND NOT EXISTS (
      SELECT 1 FROM public.bucket_balances
      WHERE bucket_id = linked_jar AND user_id = bill_user_id AND current_balance >= bill_amount
    ) THEN
      linked_jar := NULL;
    END IF;
  END IF;
  RETURN public.mark_bill_paid(bill_id, bill_user_id, linked_jar, expense_description);
END;
$$;

REVOKE EXECUTE ON FUNCTION public.pay_recurring_jar(uuid, uuid, date), public.pay_linked_bill(uuid, uuid, uuid, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pay_recurring_jar(uuid, uuid, date), public.pay_linked_bill(uuid, uuid, uuid, text)
  TO authenticated, service_role;

-- Undo after reverting the app:
-- DROP FUNCTION public.pay_recurring_jar(uuid, uuid, date), public.pay_linked_bill(uuid, uuid, uuid, text);
-- CREATE OR REPLACE FUNCTION public.split_income_entry(p_income_entry_id uuid, p_fixed_allocations jsonb)
-- RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
-- DECLARE entry record;
-- BEGIN
--   SELECT id, user_id, amount INTO entry FROM public.income_entries
--   WHERE id = p_income_entry_id AND user_id = auth.uid() FOR UPDATE;
--   IF NOT FOUND THEN RAISE EXCEPTION 'Income entry not found'; END IF;
--   DELETE FROM public.bucket_transactions WHERE user_id = entry.user_id AND income_entry_id = entry.id;
--   PERFORM public.allocate_income_to_buckets(entry.user_id, entry.id, entry.amount, p_fixed_allocations);
-- END;
-- $$;
