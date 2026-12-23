-- Income assigned from a synced bank transaction was credited to the jars twice: once by the
-- income_entries trigger and once by the split the user chose.

CREATE OR REPLACE FUNCTION assign_plaid_income_to_buckets(
  p_user_id uuid,
  p_transaction_id uuid,
  p_allocations jsonb,
  p_note text DEFAULT NULL
)
RETURNS jsonb AS $$
DECLARE
  v_transaction plaid_transactions%ROWTYPE;
  v_income_entry_id uuid;
  v_bucket_id uuid;
  v_amount numeric;
  v_total numeric := 0;
BEGIN
  SELECT * INTO v_transaction
  FROM plaid_transactions
  WHERE id = p_transaction_id AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Plaid transaction not found';
  END IF;

  IF v_transaction.transaction_type != 'income' THEN
    RAISE EXCEPTION 'Plaid transaction is not income';
  END IF;

  IF v_transaction.review_status = 'assigned' THEN
    RAISE EXCEPTION 'Plaid transaction is already assigned';
  END IF;

  SELECT COALESCE(SUM(value::numeric), 0) INTO v_total
  FROM jsonb_each_text(p_allocations);

  IF v_total <= 0 OR v_total > ABS(v_transaction.amount) + 0.01 THEN
    RAISE EXCEPTION 'Invalid allocation total';
  END IF;

  INSERT INTO income_entries (user_id, amount, source, notes, entry_date)
  VALUES (
    p_user_id,
    v_total,
    COALESCE(v_transaction.merchant_name, v_transaction.name, 'Plaid income'),
    COALESCE(p_note, 'Imported from Plaid transaction') || ' · Plaid transaction: ' || v_transaction.plaid_transaction_id,
    v_transaction.date
  )
  RETURNING id INTO v_income_entry_id;

  -- The insert above fires allocate_income_trigger, which splits the income by jar
  -- percentage. The caller chose the jars, so that split must not be added on top.
  DELETE FROM bucket_transactions
  WHERE user_id = p_user_id AND income_entry_id = v_income_entry_id;

  FOR v_bucket_id, v_amount IN
    SELECT key::uuid, value::numeric
    FROM jsonb_each_text(p_allocations)
  LOOP
    IF v_amount > 0 THEN
      INSERT INTO bucket_transactions (user_id, bucket_id, income_entry_id, amount, type, description)
      VALUES (
        p_user_id,
        v_bucket_id,
        v_income_entry_id,
        v_amount,
        'deposit',
        COALESCE(p_note, 'Plaid income split') || ': ' || COALESCE(v_transaction.merchant_name, v_transaction.name)
      );

      INSERT INTO plaid_transaction_allocations (user_id, plaid_transaction_id, bucket_id, amount, allocation_type, income_entry_id)
      VALUES (p_user_id, p_transaction_id, v_bucket_id, v_amount, 'income_split', v_income_entry_id);
    END IF;
  END LOOP;

  UPDATE plaid_transactions
  SET review_status = 'assigned',
      income_entry_id = v_income_entry_id,
      assignment_note = p_note,
      matched_bucket_id = NULL,
      assigned_at = now(),
      updated_at = now()
  WHERE id = p_transaction_id;

  RETURN jsonb_build_object('income_entry_id', v_income_entry_id, 'allocated_total', v_total);
END;
$$ LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp;
