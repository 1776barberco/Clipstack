-- Removing a jar changes where the expense is shown, not what was spent.
ALTER TABLE public.expenses
  DROP CONSTRAINT expenses_bucket_id_fkey,
  ADD CONSTRAINT expenses_bucket_id_fkey FOREIGN KEY (bucket_id)
    REFERENCES public.bucket_configs(id) ON DELETE SET NULL;

-- Undo (keeps expenses already unassigned):
-- ALTER TABLE public.expenses
--   DROP CONSTRAINT expenses_bucket_id_fkey,
--   ADD CONSTRAINT expenses_bucket_id_fkey FOREIGN KEY (bucket_id)
--     REFERENCES public.bucket_configs(id) ON DELETE CASCADE;
