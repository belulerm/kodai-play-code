import { supabase } from '@/integrations/supabase/client';
import type { UserProgress } from '@/store/useAppStore';

const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL as string | undefined;
const SUPABASE_ANON_KEY = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY as string | undefined;
const DIRECT_PISTON_URL = import.meta.env.VITE_PISTON_URL as string | undefined;

const MARKUP_LANGUAGES = new Set(['html', 'css']);
const EXECUTION_TIMEOUT_MS = 14_000;
const MAX_RUNTIME_ERROR_LENGTH = 800;
const MAX_DISPLAYED_MISSING_SELECTORS = 3;

/** Strip noise so structurally identical code compares equal. */
export function normalizeCode(code: string): string {
  return code
    .replace(/\/\/.*$/gm, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\s+/g, '')
    .replace(/["'`]/g, '"')
    .replace(/;/g, '')
    .toLowerCase();
}

export interface ChallengeSpec {
  /** Challenge ID in Supabase for server-side test cases & XP grading. */
  challengeId?: string;
  /** Legacy field (kept for backwards compatibility). */
  expectedCode?: string;
  /** Preferred field for expected runtime output / expected markup. */
  expectedOutput?: string;
  /** Challenge programming language (e.g. javascript, python, cpp, java, html, css). */
  language?: string;
  /** Execution mode: 'submit' grades against test cases; 'run' only executes. */
  mode?: 'run' | 'submit';
  /** Optional custom stdin for 'run' mode. */
  stdin?: string;
  /** Optional regex fallback used by legacy sync validator. */
  pattern?: RegExp;
  /** Optional selectors for markup challenges. */
  requiredSelectors?: string[];
  /** Set to false to bypass the Supabase Edge Function and call VITE_PISTON_URL directly (local dev). */
  useBackend?: boolean;
}

export interface TestCaseResult {
  index: number;
  passed: boolean;
  isHidden: boolean;
  stdin?: string;
  expected?: string;
  actual?: string;
  error?: string;
}

export type ExecutionStatus =
  | 'accepted'
  | 'ok'
  | 'wrong_answer'
  | 'compile_error'
  | 'runtime_error'
  | 'timeout'
  | 'memory_limit'
  | 'service_error'
  | 'validation_error';

export interface ValidationResult {
  isValid: boolean;
  status?: ExecutionStatus;
  message: string;
  stdout?: string;
  stderr?: string;
  compileStderr?: string;
  expected?: string;
  actual?: string;
  executionTimeMs?: number;
  memoryKb?: number;
  testResults?: TestCaseResult[];
  /** True when the backend Edge Function already persisted progress & awarded XP. */
  serverGraded?: boolean;
  alreadyCompleted?: boolean;
  xpAwarded?: number;
  newXp?: number;
  newLevel?: number;
  progress?: UserProgress | null;
}

interface PistonStageResult {
  stdout?: string;
  stderr?: string;
  output?: string;
  code?: number | null;
  signal?: string | null;
}

interface DirectPistonOutcome {
  status: ExecutionStatus;
  stdout: string;
  stderr: string;
  compileStderr: string;
  error?: string;
}

function normalizeOutput(value: string): string {
  return value.replace(/\r\n/g, '\n').trim().toLowerCase();
}

function toUserRuntimeError(stderr: string): string {
  const compact = stderr.trim();
  if (!compact) return 'Runtime error occurred while executing your code.';
  if (compact.length <= MAX_RUNTIME_ERROR_LENGTH) return compact;
  return `${compact.slice(0, MAX_RUNTIME_ERROR_LENGTH)}…`;
}

function getExpectedValue(spec: ChallengeSpec): string {
  return (spec.expectedOutput ?? spec.expectedCode ?? '').trim();
}

function isMarkupLanguage(language?: string): boolean {
  if (!language) return false;
  return MARKUP_LANGUAGES.has(language.toLowerCase());
}

/**
 * Maps platform language identifiers to self-hosted Piston runtime names and entry filenames.
 */
const PISTON_LANGUAGE_MAP: Record<string, { runtime: string; filename: string }> = {
  javascript: { runtime: 'node', filename: 'main.js' },
  js: { runtime: 'node', filename: 'main.js' },
  typescript: { runtime: 'typescript', filename: 'main.ts' },
  ts: { runtime: 'typescript', filename: 'main.ts' },
  python: { runtime: 'python', filename: 'main.py' },
  py: { runtime: 'python', filename: 'main.py' },
  java: { runtime: 'java', filename: 'Main.java' },
  csharp: { runtime: 'csharp.net', filename: 'Program.cs' },
  'c#': { runtime: 'csharp.net', filename: 'Program.cs' },
  cpp: { runtime: 'gcc', filename: 'main.cpp' },
  'c++': { runtime: 'gcc', filename: 'main.cpp' },
  c: { runtime: 'gcc', filename: 'main.c' },
  go: { runtime: 'go', filename: 'main.go' },
  rust: { runtime: 'rust', filename: 'main.rs' },
};

export function toPistonLanguage(language: string): { runtime: string; filename: string } {
  const key = language.trim().toLowerCase();
  return PISTON_LANGUAGE_MAP[key] ?? { runtime: key, filename: 'main.txt' };
}

/**
 * Primary production path: sends code to the Supabase `execute-code` Edge Function,
 * which proxies securely to our self-hosted Piston server and grades test cases server-side.
 */
async function executeViaSupabaseEdge(
  userCode: string,
  language: string,
  spec: ChallengeSpec,
): Promise<ValidationResult> {
  if (!SUPABASE_URL) {
    return {
      isValid: false,
      status: 'service_error',
      message: 'Backend execution URL is not configured.',
    };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), EXECUTION_TIMEOUT_MS);

  try {
    const { data: sessionData } = await supabase.auth.getSession();
    const token = sessionData.session?.access_token ?? SUPABASE_ANON_KEY ?? '';

    const response = await fetch(`${SUPABASE_URL}/functions/v1/execute-code`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(SUPABASE_ANON_KEY ? { apikey: SUPABASE_ANON_KEY } : {}),
      },
      signal: controller.signal,
      body: JSON.stringify({
        code: userCode,
        language,
        challengeId: spec.challengeId,
        mode: spec.mode ?? (spec.challengeId ? 'submit' : 'run'),
        stdin: spec.stdin ?? '',
      }),
    });

    const data = await response.json().catch(() => null);

    if (!data || typeof data !== 'object') {
      return {
        isValid: false,
        status: 'service_error',
        message: `Execution service returned HTTP ${response.status}.`,
      };
    }

    return {
      isValid: Boolean(data.isValid),
      status: data.status as ExecutionStatus | undefined,
      message: typeof data.message === 'string' ? data.message : 'Execution completed.',
      stdout: typeof data.stdout === 'string' ? data.stdout : '',
      stderr: typeof data.stderr === 'string' ? data.stderr : '',
      compileStderr: typeof data.compileStderr === 'string' ? data.compileStderr : '',
      expected: typeof data.expected === 'string' ? data.expected : undefined,
      actual: typeof data.actual === 'string' ? data.actual : undefined,
      executionTimeMs: typeof data.executionTimeMs === 'number' ? data.executionTimeMs : undefined,
      memoryKb: typeof data.memoryKb === 'number' ? data.memoryKb : undefined,
      testResults: Array.isArray(data.testResults) ? data.testResults : undefined,
      serverGraded: Boolean(spec.challengeId && sessionData.session?.access_token),
      alreadyCompleted: Boolean(data.alreadyCompleted),
      xpAwarded: typeof data.xpAwarded === 'number' ? data.xpAwarded : 0,
      newXp: typeof data.newXp === 'number' ? data.newXp : undefined,
      newLevel: typeof data.newLevel === 'number' ? data.newLevel : undefined,
      progress: (data.progress as UserProgress | null | undefined) ?? null,
    };
  } catch (error) {
    const isAbort = error instanceof Error && error.name === 'AbortError';
    return {
      isValid: false,
      status: isAbort ? 'timeout' : 'service_error',
      message: isAbort
        ? 'Execution timed out. Please check for infinite loops and try again.'
        : 'Execution service is temporarily unavailable. Please try again.',
    };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Direct Piston call (for local Docker development when `useBackend: false`).
 * Self-hosted Piston serves at `http://localhost:2000/api/v2/execute`.
 */
async function executeWithDirectPiston(
  userCode: string,
  language: string,
  stdin = '',
): Promise<DirectPistonOutcome> {
  if (!DIRECT_PISTON_URL) {
    return {
      status: 'service_error',
      stdout: '',
      stderr: '',
      compileStderr: '',
      error: 'VITE_PISTON_URL is not configured.',
    };
  }

  const { runtime, filename } = toPistonLanguage(language);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), EXECUTION_TIMEOUT_MS);

  try {
    const response = await fetch(DIRECT_PISTON_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        language: runtime,
        version: '*',
        files: [{ name: filename, content: userCode }],
        stdin,
      }),
    });

    if (!response.ok) {
      return {
        status: 'service_error',
        stdout: '',
        stderr: '',
        compileStderr: '',
        error: `Execution service returned HTTP ${response.status}.`,
      };
    }

    const data = (await response.json()) as {
      compile?: PistonStageResult;
      run?: PistonStageResult;
      message?: string;
    };

    if (data.compile && data.compile.code !== 0 && data.compile.code !== undefined && data.compile.code !== null) {
      const compileErr = toUserRuntimeError(data.compile.stderr || data.compile.output || 'Compilation failed.');
      return {
        status: 'compile_error',
        stdout: data.compile.stdout ?? '',
        stderr: '',
        compileStderr: compileErr,
        error: compileErr,
      };
    }

    if (!data.run) {
      return {
        status: 'service_error',
        stdout: '',
        stderr: '',
        compileStderr: '',
        error: data.message || 'Execution service returned an invalid response.',
      };
    }

    const stdout = typeof data.run.stdout === 'string' ? data.run.stdout : '';
    const stderr = typeof data.run.stderr === 'string' ? data.run.stderr : '';
    const exitCode = typeof data.run.code === 'number' ? data.run.code : 0;

    if (data.run.signal === 'SIGKILL') {
      return {
        status: 'timeout',
        stdout,
        stderr: toUserRuntimeError(stderr || 'Execution timed out.'),
        compileStderr: '',
        error: 'Execution timed out.',
      };
    }

    if (exitCode !== 0 || (!stdout.trim() && stderr.trim())) {
      const runtimeErr = toUserRuntimeError(stderr || `Exited with code ${exitCode}.`);
      return {
        status: 'runtime_error',
        stdout,
        stderr: runtimeErr,
        compileStderr: '',
        error: runtimeErr,
      };
    }

    return {
      status: 'ok',
      stdout,
      stderr,
      compileStderr: '',
    };
  } catch (error) {
    const isAbort = error instanceof Error && error.name === 'AbortError';
    return {
      status: isAbort ? 'timeout' : 'service_error',
      stdout: '',
      stderr: '',
      compileStderr: '',
      error: isAbort
        ? 'Execution timed out. Please try again.'
        : 'Execution service is temporarily unavailable. Please try again.',
    };
  } finally {
    clearTimeout(timeout);
  }
}

function getExpectedSelectors(expectedMarkup: string, spec: ChallengeSpec): string[] {
  if (spec.requiredSelectors && spec.requiredSelectors.length > 0) {
    return spec.requiredSelectors;
  }

  const expectedDoc = new DOMParser().parseFromString(expectedMarkup, 'text/html');
  const elements = Array.from(expectedDoc.body.querySelectorAll('*'));
  const selectors = new Set<string>();

  for (const element of elements) {
    const tag = element.tagName.toLowerCase();
    selectors.add(tag);

    if (element.id) selectors.add(`#${element.id}`);

    const classList = Array.from(element.classList);
    for (const className of classList) {
      selectors.add(`.${className}`);
      selectors.add(`${tag}.${className}`);
    }
  }

  return Array.from(selectors);
}

function validateMarkupStructure(userCode: string, expectedMarkup: string, spec: ChallengeSpec): ValidationResult {
  try {
    const userDoc = new DOMParser().parseFromString(userCode, 'text/html');
    const selectors = getExpectedSelectors(expectedMarkup, spec);

    if (selectors.length === 0) {
      return {
        isValid: false,
        status: 'validation_error',
        message: 'Markup validation failed: no expected DOM selectors were provided.',
      };
    }

    const missingSelectors = selectors.filter((selector) => !userDoc.querySelector(selector));
    if (missingSelectors.length > 0) {
      return {
        isValid: false,
        status: 'wrong_answer',
        message: `Missing expected element(s): ${missingSelectors.slice(0, MAX_DISPLAYED_MISSING_SELECTORS).join(', ')}`,
      };
    }

    return {
      isValid: true,
      status: 'accepted',
      message: 'Markup structure is valid.',
    };
  } catch {
    return {
      isValid: false,
      status: 'validation_error',
      message: 'Invalid HTML/CSS content. Please check your markup.',
    };
  }
}

/**
 * Detailed async validator (primary architecture).
 * - Programming languages: executes via Supabase `execute-code` Edge Function → self-hosted Piston
 *   (or direct Piston in local dev when `useBackend: false`).
 * - HTML/CSS: parses into virtual DOM and validates via required selectors.
 */
export async function validateChallengeDetailed(
  userCode: string,
  spec: ChallengeSpec,
): Promise<ValidationResult> {
  const expected = getExpectedValue(spec);
  const language = (spec.language ?? 'javascript').toLowerCase();

  if (!userCode.trim()) {
    return {
      isValid: false,
      status: 'validation_error',
      message: 'Please provide code before running validation.',
    };
  }

  if (isMarkupLanguage(language)) {
    if (!expected) {
      return {
        isValid: false,
        status: 'validation_error',
        message: 'Challenge expected output is missing.',
      };
    }
    return validateMarkupStructure(userCode, expected, spec);
  }

  // Prefer secure backend Edge Function whenever Supabase is configured
  const shouldUseBackend = spec.useBackend !== false && Boolean(SUPABASE_URL);
  if (shouldUseBackend) {
    return executeViaSupabaseEdge(userCode, language, spec);
  }

  // Fallback for local direct Piston development
  const execution = await executeWithDirectPiston(userCode, language, spec.stdin ?? '');

  if (execution.error) {
    return {
      isValid: false,
      status: execution.status,
      message: execution.error,
      stdout: execution.stdout,
      stderr: execution.stderr,
      compileStderr: execution.compileStderr,
      expected: expected || undefined,
    };
  }

  const actual = execution.stdout.trim();
  if (spec.mode === 'run' || !expected) {
    return {
      isValid: true,
      status: 'ok',
      message: 'Code executed successfully.',
      stdout: execution.stdout,
      stderr: execution.stderr,
      actual,
    };
  }

  const matches = normalizeOutput(actual) === normalizeOutput(expected);
  if (!matches) {
    return {
      isValid: false,
      status: 'wrong_answer',
      message: 'Output did not match expected output.',
      stdout: execution.stdout,
      expected,
      actual,
    };
  }

  return {
    isValid: true,
    status: 'accepted',
    message: 'Output matches expected output.',
    stdout: execution.stdout,
    expected,
    actual,
  };
}

/**
 * Legacy sync validator kept for backwards compatibility with existing callers (e.g. landing page).
 * Prefer `validateChallengeDetailed` for execution-based validation.
 */
export function validateChallenge(
  userCode: string,
  spec: ChallengeSpec,
): boolean {
  if (isMarkupLanguage(spec.language)) {
    return validateMarkupStructure(userCode, getExpectedValue(spec), spec).isValid;
  }

  const normalised = normalizeCode(userCode);
  const expected = normalizeCode(getExpectedValue(spec));

  if (normalised === expected) return true;
  if (spec.pattern && spec.pattern.test(normalised)) return true;

  return false;
}
