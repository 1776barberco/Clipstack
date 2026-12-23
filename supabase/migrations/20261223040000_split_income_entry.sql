-- Replaces an income entry's jar deposits with a split the user chose, in one transaction.
-- The app used to delete the automatic deposits and then call allocate_income_to_buckets in a
-- second request. When that request failed, the income was in no jar at all.

CREATE OR REPLACE FUNCTION public.split_income_entry(
  p_income_entry_id uuid,
  p_fixed_allocations jsonb
)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_income public.income_entries%ROWTYPE;
BEGIN
  SELECT * INTO v_income
  FROM public.income_entries
  WHERE id = p_income_entry_id AND user_id = auth.uid()
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Income entry not found';
  END IF;

  DELETE FROM public.bucket_transactions
  WHERE user_id = v_income.user_id AND income_entry_id = v_income.id;

  PERFORM public.allocate_income_to_buckets(v_income.user_id, v_income.id, v_income.amount, p_fixed_allocations);
END;
$$;

REVOKE EXECUTE ON FUNCTION public.split_income_entry(uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.split_income_entry(uuid, jsonb) TO authenticated;
