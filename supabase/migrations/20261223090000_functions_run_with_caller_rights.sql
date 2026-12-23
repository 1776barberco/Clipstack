-- Database functions run with the caller's rights, so the row level security policies of the tables apply.
DO $$
DECLARE
  v_function record;
BEGIN
  FOR v_function IN
    SELECT p.oid::regprocedure AS signature, p.prorettype = 'trigger'::regtype AS is_trigger
    FROM pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace
      AND p.proname IN (
        'adjust_account_balance',
        'advance_jar_due_date',
        'allocate_income_to_buckets',
        'assign_plaid_expense_to_bucket',
        'assign_plaid_income_to_buckets',
        'clear_user_transaction_history',
        'create_jar_for_upcoming_bill',
        'delete_expense_entry',
        'delete_income_entry',
        'get_stability_score',
        'mark_bill_paid',
        'skip_bill',
        'sync_jar_for_upcoming_bill',
        'trigger_adjust_account_for_expense',
        'trigger_adjust_account_for_income',
        'trigger_allocate_income',
        'update_user_streak'
      )
  LOOP
    EXECUTE format('ALTER FUNCTION %s SECURITY INVOKER SET search_path = public, pg_temp', v_function.signature);
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon', v_function.signature);
    IF NOT v_function.is_trigger THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated, service_role', v_function.signature);
    END IF;
  END LOOP;
END;
$$;

-- The app does not read these two views.
REVOKE ALL ON public.weekly_income_summary, public.weekly_expense_summary FROM PUBLIC, anon, authenticated;
