-- A disconnect removes the imported feed, but the user's ledger entries survive.
-- Keep only the identity needed to recognize those entries on the next import.
CREATE TABLE public.disconnected_reviews (
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  transaction_id text NOT NULL,
  amount numeric(12,2) NOT NULL,
  income_entry_id uuid REFERENCES public.income_entries(id) ON DELETE CASCADE,
  expense_id uuid REFERENCES public.expenses(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, transaction_id),
  CHECK (num_nonnulls(income_entry_id, expense_id) = 1)
);
ALTER TABLE public.disconnected_reviews ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.disconnected_reviews FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, DELETE ON public.disconnected_reviews TO authenticated, service_role;
CREATE POLICY own_reviews ON public.disconnected_reviews FOR ALL
  USING (user_id = auth.uid()) WITH CHECK (
    user_id = auth.uid() AND (
      EXISTS (SELECT 1 FROM public.income_entries WHERE id = income_entry_id AND user_id = auth.uid())
      OR EXISTS (SELECT 1 FROM public.expenses WHERE id = expense_id AND user_id = auth.uid())
    )
  );

CREATE FUNCTION public.remove_bank_review() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
BEGIN
  IF OLD.income_entry_id IS NULL AND OLD.expense_id IS NULL THEN RETURN NULL; END IF;

  -- A profile deletion also cascades through the feed and the ledger.
  IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = OLD.user_id) THEN RETURN NULL; END IF;

  -- A posted replacement may already own this entry when the pending row goes away.
  IF EXISTS (SELECT 1 FROM public.plaid_transactions WHERE user_id = OLD.user_id
             AND (income_entry_id = OLD.income_entry_id OR expense_id = OLD.expense_id)) THEN
    RETURN NULL;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.plaid_items WHERE id = OLD.plaid_item_id) THEN
    INSERT INTO public.disconnected_reviews (user_id, transaction_id, amount, income_entry_id, expense_id)
    VALUES (OLD.user_id, OLD.plaid_transaction_id, OLD.amount, OLD.income_entry_id, OLD.expense_id);
  ELSIF OLD.income_entry_id IS NOT NULL THEN
    -- Both AFTER DELETE events can see the last reference gone in the same statement.
    PERFORM public.delete_income_entry(id, user_id) FROM public.income_entries
    WHERE id = OLD.income_entry_id AND user_id = OLD.user_id;
  ELSE
    PERFORM public.delete_expense_entry(id, user_id) FROM public.expenses
    WHERE id = OLD.expense_id AND user_id = OLD.user_id;
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER remove_bank_review AFTER DELETE ON public.plaid_transactions
  FOR EACH ROW EXECUTE FUNCTION public.remove_bank_review();

CREATE FUNCTION public.restore_bank_review() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE
  saved record;
  candidate text;
BEGIN
  SELECT transaction_id INTO candidate FROM public.disconnected_reviews
  WHERE user_id = NEW.user_id AND transaction_id IN (NEW.plaid_transaction_id, NEW.pending_transaction_id)
  ORDER BY (transaction_id = NEW.plaid_transaction_id) DESC LIMIT 1;
  IF candidate IS NULL THEN RETURN NULL; END IF;

  DELETE FROM public.disconnected_reviews WHERE user_id = NEW.user_id AND transaction_id = candidate
  RETURNING amount, income_entry_id, expense_id INTO saved;
  IF NOT FOUND THEN RETURN NULL; END IF;
  -- The pending and posted ids may be aliases for this one ledger entry.
  DELETE FROM public.disconnected_reviews WHERE user_id = NEW.user_id
    AND (income_entry_id = saved.income_entry_id OR expense_id = saved.expense_id);

  -- A different amount needs a fresh review, just as it would during continuous sync.
  IF saved.amount = NEW.amount THEN
    UPDATE public.plaid_transactions
    SET review_status = 'assigned', income_entry_id = saved.income_entry_id, expense_id = saved.expense_id,
        matched_bucket_id = (SELECT bucket_id FROM public.expenses WHERE id = saved.expense_id AND user_id = NEW.user_id)
    WHERE user_id = NEW.user_id AND plaid_account_id = NEW.plaid_account_id
      AND review_status = 'needs_review' AND amount = NEW.amount
      AND (id = NEW.id OR (pending AND plaid_transaction_id = NEW.pending_transaction_id)
           OR (NEW.pending AND pending_transaction_id = NEW.plaid_transaction_id));
  ELSIF saved.income_entry_id IS NOT NULL THEN
    PERFORM public.delete_income_entry(saved.income_entry_id, NEW.user_id);
  ELSE
    PERFORM public.delete_expense_entry(saved.expense_id, NEW.user_id);
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER restore_bank_review AFTER INSERT ON public.plaid_transactions
  FOR EACH ROW EXECUTE FUNCTION public.restore_bank_review();

CREATE FUNCTION public.sync_bank_review() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
BEGIN
  -- ON DELETE SET NULL has released the entry. Retire the old split as well.
  IF (OLD.income_entry_id IS NOT NULL OR OLD.expense_id IS NOT NULL)
     AND NEW.income_entry_id IS NULL AND NEW.expense_id IS NULL THEN
    DELETE FROM public.plaid_transaction_allocations WHERE plaid_transaction_id = OLD.id AND user_id = OLD.user_id;
    NEW.review_status := 'needs_review';
    NEW.matched_bucket_id := NULL;
    NEW.assignment_note := NULL;
    NEW.assigned_at := NULL;
  ELSIF NEW.review_status = 'assigned' AND NOT NEW.pending THEN
    UPDATE public.income_entries SET entry_date = NEW.date
    WHERE id = NEW.income_entry_id AND user_id = NEW.user_id AND entry_date <> NEW.date;
    UPDATE public.expenses SET entry_date = NEW.date
    WHERE id = NEW.expense_id AND user_id = NEW.user_id AND entry_date <> NEW.date;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER sync_bank_review BEFORE UPDATE OF income_entry_id, expense_id, date, pending ON public.plaid_transactions
  FOR EACH ROW WHEN ((OLD.income_entry_id, OLD.expense_id, OLD.date, OLD.pending)
    IS DISTINCT FROM (NEW.income_entry_id, NEW.expense_id, NEW.date, NEW.pending))
  EXECUTE FUNCTION public.sync_bank_review();

REVOKE EXECUTE ON FUNCTION public.remove_bank_review(), public.restore_bank_review(), public.sync_bank_review()
  FROM PUBLIC, anon, authenticated;

-- Undo in one transaction. Retain disconnected links for recovery.
-- DROP TRIGGER sync_bank_review ON public.plaid_transactions;
-- DROP TRIGGER restore_bank_review ON public.plaid_transactions;
-- DROP TRIGGER remove_bank_review ON public.plaid_transactions;
-- DROP FUNCTION public.sync_bank_review(), public.restore_bank_review(), public.remove_bank_review();
-- REVOKE ALL ON public.disconnected_reviews FROM authenticated, service_role;
-- ALTER TABLE public.disconnected_reviews RENAME TO archived_disconnected_reviews;
