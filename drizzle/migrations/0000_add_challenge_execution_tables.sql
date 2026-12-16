-- Phase 1: Multi-language templates & test-case support for server-side code execution

-- Optional language column on challenges (NULL = language-agnostic, uses user's target language)
ALTER TABLE public.challenges
  ADD COLUMN IF NOT EXISTS language TEXT;

-- Per-language starter code templates for each challenge
CREATE TABLE IF NOT EXISTS public.challenge_templates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  challenge_id UUID NOT NULL REFERENCES public.challenges(id) ON DELETE CASCADE,
  language TEXT NOT NULL,
  initial_code TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (challenge_id, language)
);

ALTER TABLE public.challenge_templates ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Authenticated users can view challenge templates"
  ON public.challenge_templates FOR SELECT
  TO authenticated
  USING (true);

-- Structured test cases (visible + hidden) evaluated server-side by the execute-code Edge Function
CREATE TABLE IF NOT EXISTS public.challenge_test_cases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  challenge_id UUID NOT NULL REFERENCES public.challenges(id) ON DELETE CASCADE,
  stdin TEXT NOT NULL DEFAULT '',
  expected_stdout TEXT NOT NULL,
  is_hidden BOOLEAN NOT NULL DEFAULT false,
  order_index INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_challenge_test_cases_challenge_order
  ON public.challenge_test_cases (challenge_id, order_index);

ALTER TABLE public.challenge_test_cases ENABLE ROW LEVEL SECURITY;

-- Students can only read non-hidden sample test cases from the client;
-- the execute-code Edge Function uses service_role to evaluate all test cases.
CREATE POLICY "Authenticated users can view public test cases"
  ON public.challenge_test_cases FOR SELECT
  TO authenticated
  USING (is_hidden = false);
