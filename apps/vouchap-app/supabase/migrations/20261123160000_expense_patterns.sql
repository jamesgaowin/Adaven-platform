-- Recurring expense patterns for Chat "same as last month" reuse (P1 weak learning).
-- Optional: app degrades gracefully if this table is absent.

CREATE TABLE IF NOT EXISTS public.expense_patterns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  space_id uuid NOT NULL REFERENCES public.spaces (id) ON DELETE CASCADE,
  label text NOT NULL,
  label_aliases text[] NOT NULL DEFAULT '{}',
  entity_id uuid REFERENCES public.entities (id) ON DELETE SET NULL,
  account_id uuid REFERENCES public.accounts (id) ON DELETE SET NULL,
  typical_amount numeric,
  currency text,
  category_id uuid REFERENCES public.categories (id) ON DELETE SET NULL,
  last_receipt_id uuid REFERENCES public.receipts (id) ON DELETE SET NULL,
  use_count integer NOT NULL DEFAULT 0,
  last_used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_expense_patterns_space_id ON public.expense_patterns (space_id);
CREATE INDEX IF NOT EXISTS idx_expense_patterns_space_label ON public.expense_patterns (space_id, lower(label));

ALTER TABLE public.expense_patterns ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS expense_patterns_select ON public.expense_patterns;
CREATE POLICY expense_patterns_select ON public.expense_patterns
  FOR SELECT TO authenticated
  USING (
    space_id IN (SELECT space_id FROM public.user_spaces WHERE user_id = auth.uid())
  );

DROP POLICY IF EXISTS expense_patterns_insert ON public.expense_patterns;
CREATE POLICY expense_patterns_insert ON public.expense_patterns
  FOR INSERT TO authenticated
  WITH CHECK (
    space_id IN (SELECT space_id FROM public.user_spaces WHERE user_id = auth.uid())
  );

DROP POLICY IF EXISTS expense_patterns_update ON public.expense_patterns;
CREATE POLICY expense_patterns_update ON public.expense_patterns
  FOR UPDATE TO authenticated
  USING (
    space_id IN (SELECT space_id FROM public.user_spaces WHERE user_id = auth.uid())
  )
  WITH CHECK (
    space_id IN (SELECT space_id FROM public.user_spaces WHERE user_id = auth.uid())
  );

DROP POLICY IF EXISTS expense_patterns_delete ON public.expense_patterns;
CREATE POLICY expense_patterns_delete ON public.expense_patterns
  FOR DELETE TO authenticated
  USING (
    space_id IN (SELECT space_id FROM public.user_spaces WHERE user_id = auth.uid())
  );

GRANT SELECT, INSERT, UPDATE, DELETE ON public.expense_patterns TO authenticated;
GRANT ALL ON public.expense_patterns TO service_role;
