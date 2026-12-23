-- Two overlapping "mark as paid" calls both read the bill as pending, so one bill became two
-- expenses and two next bills. The row lock makes the second call wait and then find it paid.

CREATE OR REPLACE FUNCTION public.mark_bill_paid(
  bill_id uuid,
  bill_user_id uuid,
  expense_bucket_id uuid DEFAULT NULL,
  expense_description text DEFAULT NULL
)
RETURNS json AS $$
DECLARE
  bill_record public.upcoming_bills;
  new_expense_id uuid;
  next_bill_id uuid;
  next_due_date date;
  result json;
BEGIN
  -- Verify ownership and fetch bill
  SELECT * INTO bill_record
  FROM public.upcoming_bills
  WHERE id = bill_id AND user_id = bill_user_id AND status = 'pending'
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Bill not found or already processed';
  END IF;

  -- Create expense record
  INSERT INTO public.expenses (
    user_id,
    bucket_id,
    amount,
    description,
    category,
    entry_date
  ) VALUES (
    bill_user_id,
    expense_bucket_id,
    bill_record.amount,
    COALESCE(expense_description, bill_record.name),
    bill_record.category,
    bill_record.due_date
  )
  RETURNING id INTO new_expense_id;

  -- Update bill status and link to expense
  UPDATE public.upcoming_bills
  SET status = 'paid',
      linked_expense_id = new_expense_id,
      updated_at = now()
  WHERE id = bill_id;

  -- If recurring, create next bill and keep it connected to the same jar
  IF bill_record.is_recurring AND bill_record.recurring_interval IS NOT NULL THEN
    next_due_date := CASE bill_record.recurring_interval
      WHEN 'weekly' THEN bill_record.due_date + interval '7 days'
      WHEN 'biweekly' THEN bill_record.due_date + interval '14 days'
      WHEN 'monthly' THEN bill_record.due_date + interval '1 month'
      WHEN 'quarterly' THEN bill_record.due_date + interval '3 months'
    END;

    INSERT INTO public.upcoming_bills (
      user_id, name, amount, due_date, category,
      is_recurring, recurring_interval, notes, linked_bucket_id
    ) VALUES (
      bill_user_id,
      bill_record.name,
      bill_record.amount,
      next_due_date,
      bill_record.category,
      true,
      bill_record.recurring_interval,
      bill_record.notes,
      bill_record.linked_bucket_id
    )
    RETURNING id INTO next_bill_id;

    IF bill_record.linked_bucket_id IS NOT NULL THEN
      UPDATE public.bucket_configs
        SET target_amount = bill_record.amount,
            due_date = next_due_date,
            is_recurring = true,
            recurring_interval = bill_record.recurring_interval,
            updated_at = now()
        WHERE id = bill_record.linked_bucket_id
          AND user_id = bill_user_id;
    END IF;
  END IF;

  -- Return result
  SELECT json_build_object(
    'bill_id', bill_id,
    'expense_id', new_expense_id,
    'next_bill_id', next_bill_id,
    'linked_bucket_id', bill_record.linked_bucket_id,
    'amount', bill_record.amount
  ) INTO result;

  RETURN result;
END;
$$ LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp;
