-- Reserve one refresh and read its context in the same transaction.
CREATE OR REPLACE FUNCTION public.begin_coach_refresh()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
SET timezone = 'UTC'
AS $$
DECLARE
  v_user uuid := auth.uid();
  v_name text;
BEGIN
  -- Serialize refreshes for this account, including requests from different devices.
  SELECT full_name INTO STRICT v_name FROM public.profiles WHERE id = v_user FOR UPDATE;

  IF (SELECT count(*) FROM public.coach_messages
      WHERE user_id = v_user AND role = 'system' AND content = 'insight_refresh'
        AND created_at >= current_date AND created_at < current_date + 1) >= 20 THEN
    RETURN NULL;
  END IF;

  INSERT INTO public.coach_messages (user_id, role, content)
  VALUES (v_user, 'system', 'insight_refresh');

  -- The coach groups entries by Sunday and uses the four most recent weeks with income.
  RETURN jsonb_build_object(
    'full_name', v_name,
    'month', to_char(current_date, 'FMMonth'),
    'week_start', current_date - extract(dow FROM current_date)::int,
    'jars', (SELECT coalesce(jsonb_agg(j ORDER BY j.name), '[]') FROM (
      SELECT b.name, b.percentage, b.target_amount, balance.current_balance
      FROM public.bucket_configs b
      JOIN public.bucket_balances balance ON balance.bucket_id = b.id AND balance.user_id = b.user_id
      WHERE b.user_id = v_user
    ) j),
    'income', (SELECT coalesce(jsonb_agg(i ORDER BY i.week_start DESC), '[]') FROM (
      SELECT entry_date - extract(dow FROM entry_date)::int AS week_start,
             sum(amount) AS total_income, count(*) AS entry_count
      FROM public.income_entries
      WHERE user_id = v_user AND entry_date BETWEEN current_date - 84 AND current_date
      GROUP BY 1
    ) i),
    'expenses', (SELECT coalesce(jsonb_agg(e ORDER BY e.week_start DESC), '[]') FROM (
      SELECT entry_date - extract(dow FROM entry_date)::int AS week_start, sum(amount) AS total_expenses
      FROM public.expenses
      WHERE user_id = v_user AND entry_date BETWEEN current_date - 84 AND current_date
      GROUP BY 1
    ) e)
  );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.begin_coach_refresh() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.begin_coach_refresh() TO authenticated, service_role;
