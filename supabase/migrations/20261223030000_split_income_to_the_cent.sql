-- Each percentage jar's share was rounded on its own, so the jars could receive a few cents more
-- or less than the income that was logged.

CREATE OR REPLACE FUNCTION allocate_income_to_buckets(
  p_user_id uuid,
  p_income_entry_id uuid,
  p_amount decimal,
  p_fixed_allocations jsonb DEFAULT '{}'::jsonb
)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_bucket record;
  v_allocation decimal;
  v_remaining decimal := p_amount;
  v_pct_total decimal := 0;
  v_pct_seen decimal := 0;
  v_split decimal := 0;
  v_fixed_amount decimal;
  v_bucket_id text;
  v_caller_uid uuid;
BEGIN
  -- Get the caller's auth uid (may be NULL in trigger context)
  v_caller_uid := auth.uid();

  -- Authorization check: enforce when called directly via RPC (auth.uid() is set),
  -- but allow trigger context (auth.uid() is NULL) since the trigger is trusted
  IF v_caller_uid IS NOT NULL AND v_caller_uid != p_user_id THEN
    RAISE EXCEPTION 'Unauthorized';
  END IF;

  -- PASS 1: Apply manual fixed-jar allocations from the UI
  IF p_fixed_allocations IS NOT NULL AND p_fixed_allocations != '{}'::jsonb THEN
    FOR v_bucket_id, v_fixed_amount IN
      SELECT key, value::decimal
      FROM jsonb_each_text(p_fixed_allocations)
    LOOP
      IF v_fixed_amount > 0 AND EXISTS (
        SELECT 1 FROM bucket_configs WHERE id = v_bucket_id::uuid AND user_id = p_user_id
      ) THEN
        INSERT INTO bucket_transactions (
          user_id, bucket_id, income_entry_id, amount, type, description
        ) VALUES (
          p_user_id,
          v_bucket_id::uuid,
          p_income_entry_id,
          LEAST(v_fixed_amount, v_remaining),
          'deposit',
          'Manual allocation (fixed jar)'
        );
        v_remaining := v_remaining - LEAST(v_fixed_amount, v_remaining);
      END IF;
    END LOOP;
  END IF;

  -- PASS 2: Split remaining income across percentage-based jars
  IF v_remaining > 0 THEN
    SELECT COALESCE(SUM(percentage), 0) INTO v_pct_total
    FROM bucket_configs
    WHERE user_id = p_user_id
      AND (target_amount IS NULL OR target_amount = 0)
      AND percentage > 0;

    IF v_pct_total > 0 THEN
      FOR v_bucket IN
        SELECT id, percentage, is_tax_bucket
        FROM bucket_configs
        WHERE user_id = p_user_id
          AND (target_amount IS NULL OR target_amount = 0)
          AND percentage > 0
        ORDER BY priority DESC, created_at ASC, id
      LOOP
        -- Round the running total, not each share, so the shares always add up to v_remaining.
        v_pct_seen := v_pct_seen + v_bucket.percentage;
        v_allocation := ROUND(v_remaining * v_pct_seen / v_pct_total, 2) - v_split;
        v_split := v_split + v_allocation;

        IF v_allocation > 0 THEN
          INSERT INTO bucket_transactions (
            user_id, bucket_id, income_entry_id, amount, type, description
          ) VALUES (
            p_user_id,
            v_bucket.id,
            p_income_entry_id,
            v_allocation,
            'deposit',
            'Auto-allocation from income entry'
          );
        END IF;
      END LOOP;
    END IF;
  END IF;
END;
$$;
