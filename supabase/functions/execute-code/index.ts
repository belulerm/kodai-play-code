import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

const ONLINE_COMPILER_URL = "https://api.onlinecompiler.io/api/run-code-sync/";
const EXECUTION_TIMEOUT_MS = 15_000;
const RUN_TIME_LIMIT_SECONDS = 5;
const MAX_CODE_LENGTH = 50_000;
const MAX_ERROR_LENGTH = 1_000;

interface LanguageConfig {
  pistonLanguage: string;
  onlineCompilerId: string;
  filename: string;
}

const LANGUAGE_MAP: Record<string, LanguageConfig> = {
  javascript: {
    pistonLanguage: "node",
    onlineCompilerId: "nodejs-24",
    filename: "main.js",
  },
  js: {
    pistonLanguage: "node",
    onlineCompilerId: "nodejs-24",
    filename: "main.js",
  },
  typescript: {
    pistonLanguage: "typescript",
    onlineCompilerId: "typescript-deno",
    filename: "main.ts",
  },
  ts: {
    pistonLanguage: "typescript",
    onlineCompilerId: "typescript-deno",
    filename: "main.ts",
  },
  python: {
    pistonLanguage: "python",
    onlineCompilerId: "python-3.14",
    filename: "main.py",
  },
  py: {
    pistonLanguage: "python",
    onlineCompilerId: "python-3.14",
    filename: "main.py",
  },
  java: {
    pistonLanguage: "java",
    onlineCompilerId: "openjdk-25",
    filename: "Main.java",
  },
  csharp: {
    pistonLanguage: "csharp.net",
    onlineCompilerId: "dotnet-csharp-10",
    filename: "Program.cs",
  },
  "c#": {
    pistonLanguage: "csharp.net",
    onlineCompilerId: "dotnet-csharp-10",
    filename: "Program.cs",
  },
  cpp: {
    pistonLanguage: "gcc",
    onlineCompilerId: "g++-15",
    filename: "main.cpp",
  },
  "c++": {
    pistonLanguage: "gcc",
    onlineCompilerId: "g++-15",
    filename: "main.cpp",
  },
  c: {
    pistonLanguage: "gcc",
    onlineCompilerId: "gcc-15",
    filename: "main.c",
  },
  go: {
    pistonLanguage: "go",
    onlineCompilerId: "go-1.26",
    filename: "main.go",
  },
  rust: {
    pistonLanguage: "rust",
    onlineCompilerId: "rust-1.93",
    filename: "main.rs",
  },
};

interface OnlineCompilerResponse {
  output?: string;
  error?: string;
  status?: string;
  exit_code?: number | null;
  signal?: number | null;
  truncated?: boolean;
  time?: string;
  total?: string;
  memory?: string;
}

interface PistonStageResult {
  stdout?: string;
  stderr?: string;
  output?: string;
  code?: number | null;
  signal?: string | null;
}

interface PistonResponse {
  language?: string;
  version?: string;
  compile?: PistonStageResult;
  run?: PistonStageResult;
  message?: string;
}

type ExecutionStatus =
  | "ok"
  | "compile_error"
  | "runtime_error"
  | "timeout"
  | "memory_limit"
  | "service_error";

interface ExecutionOutcome {
  ok: boolean;
  status: ExecutionStatus;
  stdout: string;
  stderr: string;
  compileStderr: string;
  exitCode: number | null;
  executionTimeMs?: number;
  memoryKb?: number;
  error?: string;
}

interface TestCaseResult {
  index: number;
  passed: boolean;
  isHidden: boolean;
  stdin?: string;
  expected?: string;
  actual?: string;
  error?: string;
}

function normalizeOutput(value: string): string {
  return value.replace(/\r\n/g, "\n").trim().toLowerCase();
}

function truncateText(text: string, maxLen = MAX_ERROR_LENGTH): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxLen) return trimmed;
  return `${trimmed.slice(0, maxLen)}…`;
}

function resolveLanguage(language: string): LanguageConfig {
  const key = language.trim().toLowerCase();
  return (
    LANGUAGE_MAP[key] ?? {
      pistonLanguage: key,
      onlineCompilerId: key,
      filename: "main.txt",
    }
  );
}

/**
 * Primary execution provider: OnlineCompiler.io sync REST API.
 * Authenticated via `COMPILE_API_KEY` stored in Supabase Edge Function Secrets.
 */
async function runOnOnlineCompiler(
  apiKey: string,
  code: string,
  language: string,
  stdin: string,
): Promise<ExecutionOutcome> {
  const langConfig = resolveLanguage(language);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), EXECUTION_TIMEOUT_MS);

  try {
    const response = await fetch(ONLINE_COMPILER_URL, {
      method: "POST",
      headers: {
        Authorization: apiKey,
        "Content-Type": "application/json",
      },
      signal: controller.signal,
      body: JSON.stringify({
        compiler: langConfig.onlineCompilerId,
        code,
        input: stdin,
        time_limit: RUN_TIME_LIMIT_SECONDS,
      }),
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      console.error("OnlineCompiler HTTP error:", response.status, errText);

      if (response.status === 401 || response.status === 403) {
        return {
          ok: false,
          status: "service_error",
          stdout: "",
          stderr: "",
          compileStderr: "",
          exitCode: null,
          error: "Compiler API authentication failed. Please check COMPILE_API_KEY.",
        };
      }
      if (response.status === 429) {
        return {
          ok: false,
          status: "service_error",
          stdout: "",
          stderr: "",
          compileStderr: "",
          exitCode: null,
          error: "Compiler rate limit reached. Please wait a moment and try again.",
        };
      }

      return {
        ok: false,
        status: "service_error",
        stdout: "",
        stderr: "",
        compileStderr: "",
        exitCode: null,
        error: `Execution service returned HTTP ${response.status}.`,
      };
    }

    const data = (await response.json()) as OnlineCompilerResponse;
    const stdout = typeof data.output === "string" ? data.output : "";
    const rawError = typeof data.error === "string" ? data.error : "";
    const exitCode = typeof data.exit_code === "number" ? data.exit_code : 0;

    const parsedTimeSec = data.time ? Number.parseFloat(data.time) : Number.NaN;
    const executionTimeMs = Number.isFinite(parsedTimeSec)
      ? Math.round(parsedTimeSec * 1000)
      : undefined;

    const parsedMem = data.memory ? Number.parseInt(data.memory, 10) : Number.NaN;
    const memoryKb = Number.isFinite(parsedMem) ? parsedMem : undefined;

    if (exitCode === 124) {
      return {
        ok: false,
        status: "timeout",
        stdout,
        stderr: truncateText(rawError || "Execution timed out. Check for infinite loops."),
        compileStderr: "",
        exitCode,
        executionTimeMs,
        memoryKb,
        error: "Execution timed out. Check for infinite loops.",
      };
    }

    if (exitCode === 137 || data.signal === 9) {
      return {
        ok: false,
        status: "memory_limit",
        stdout,
        stderr: truncateText(rawError || "Memory limit exceeded."),
        compileStderr: "",
        exitCode,
        executionTimeMs,
        memoryKb,
        error: "Memory limit exceeded.",
      };
    }

    if (exitCode === 153 || data.signal === 25) {
      return {
        ok: false,
        status: "runtime_error",
        stdout,
        stderr: truncateText(rawError || "Output limit exceeded."),
        compileStderr: "",
        exitCode,
        executionTimeMs,
        memoryKb,
        error: "Output limit exceeded.",
      };
    }

    if (exitCode === 71) {
      return {
        ok: false,
        status: "runtime_error",
        stdout,
        stderr: truncateText(rawError || "Process limit exceeded."),
        compileStderr: "",
        exitCode,
        executionTimeMs,
        memoryKb,
        error: "Process limit exceeded.",
      };
    }

    if (exitCode !== 0 || data.status === "error" || (!stdout.trim() && rawError.trim())) {
      const errMsg = truncateText(rawError || `Program exited with code ${exitCode}.`);
      // Distinguish likely compilation errors for compiled languages
      const isCompiledLang = ["cpp", "c++", "c", "java", "csharp", "c#", "go", "rust", "typescript", "ts"].includes(
        language.toLowerCase(),
      );
      const looksLikeCompileError =
        isCompiledLang &&
        /error:|cannot find symbol|syntaxerror|compilation failed|expected|undefined reference|cs\d{4}/i.test(
          errMsg,
        );

      return {
        ok: false,
        status: looksLikeCompileError ? "compile_error" : "runtime_error",
        stdout,
        stderr: looksLikeCompileError ? "" : errMsg,
        compileStderr: looksLikeCompileError ? errMsg : "",
        exitCode,
        executionTimeMs,
        memoryKb,
        error: errMsg,
      };
    }

    return {
      ok: true,
      status: "ok",
      stdout,
      stderr: truncateText(rawError),
      compileStderr: "",
      exitCode,
      executionTimeMs,
      memoryKb,
    };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === "AbortError";
    return {
      ok: false,
      status: isAbort ? "timeout" : "service_error",
      stdout: "",
      stderr: "",
      compileStderr: "",
      exitCode: null,
      error: isAbort
        ? "Execution timed out. Check for infinite loops and try again."
        : "Execution service is temporarily unavailable. Please try again.",
    };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Fallback execution provider: self-hosted Piston Docker instance.
 */
async function runOnPiston(
  pistonUrl: string,
  pistonSecret: string | undefined,
  code: string,
  language: string,
  stdin: string,
): Promise<ExecutionOutcome> {
  const langConfig = resolveLanguage(language);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), EXECUTION_TIMEOUT_MS);

  try {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (pistonSecret) {
      headers["X-Piston-Secret"] = pistonSecret;
    }

    const response = await fetch(pistonUrl, {
      method: "POST",
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        language: langConfig.pistonLanguage,
        version: "*",
        files: [{ name: langConfig.filename, content: code }],
        stdin,
        compile_timeout: 10_000,
        run_timeout: RUN_TIME_LIMIT_SECONDS * 1000,
      }),
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      console.error("Piston HTTP error:", response.status, errText);
      return {
        ok: false,
        status: "service_error",
        stdout: "",
        stderr: "",
        compileStderr: "",
        exitCode: null,
        error: `Execution service returned HTTP ${response.status}.`,
      };
    }

    const data = (await response.json()) as PistonResponse;

    if (data.message && !data.run) {
      return {
        ok: false,
        status: "service_error",
        stdout: "",
        stderr: "",
        compileStderr: "",
        exitCode: null,
        error: data.message,
      };
    }

    // 1. Check compilation stage first (for C++, Java, C#, Go, Rust, etc.)
    if (
      data.compile &&
      data.compile.code !== 0 &&
      data.compile.code !== undefined &&
      data.compile.code !== null
    ) {
      const compileErr = truncateText(
        data.compile.stderr || data.compile.output || "Compilation failed.",
      );
      return {
        ok: false,
        status: "compile_error",
        stdout: data.compile.stdout ?? "",
        stderr: "",
        compileStderr: compileErr,
        exitCode: data.compile.code,
        error: compileErr,
      };
    }

    if (!data.run) {
      return {
        ok: false,
        status: "service_error",
        stdout: "",
        stderr: "",
        compileStderr: "",
        exitCode: null,
        error: "Execution service returned an invalid response.",
      };
    }

    const stdout = typeof data.run.stdout === "string" ? data.run.stdout : "";
    const stderr = typeof data.run.stderr === "string" ? data.run.stderr : "";
    const exitCode = typeof data.run.code === "number" ? data.run.code : 0;

    if (data.run.signal === "SIGKILL") {
      return {
        ok: false,
        status: "timeout",
        stdout,
        stderr: truncateText(stderr || "Execution timed out or exceeded memory limits."),
        compileStderr: "",
        exitCode,
        error: "Execution timed out or exceeded memory limits.",
      };
    }

    if (exitCode !== 0 || (!stdout.trim() && stderr.trim())) {
      const runtimeErr = truncateText(stderr || `Program exited with code ${exitCode}.`);
      return {
        ok: false,
        status: "runtime_error",
        stdout,
        stderr: runtimeErr,
        compileStderr: "",
        exitCode,
        error: runtimeErr,
      };
    }

    return {
      ok: true,
      status: "ok",
      stdout,
      stderr: truncateText(stderr),
      compileStderr: "",
      exitCode,
    };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === "AbortError";
    return {
      ok: false,
      status: isAbort ? "timeout" : "service_error",
      stdout: "",
      stderr: "",
      compileStderr: "",
      exitCode: null,
      error: isAbort
        ? "Execution timed out. Check for infinite loops and try again."
        : "Execution service is temporarily unavailable. Please try again.",
    };
  } finally {
    clearTimeout(timeout);
  }
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const COMPILE_API_KEY = Deno.env.get("COMPILE_API_KEY");
    const PISTON_API_URL = Deno.env.get("PISTON_API_URL");
    const PISTON_API_KEY = Deno.env.get("PISTON_API_KEY");
    const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
    const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY");
    const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

    if (!COMPILE_API_KEY && !PISTON_API_URL) {
      return jsonResponse(
        {
          isValid: false,
          status: "service_error",
          message:
            "Neither COMPILE_API_KEY nor PISTON_API_URL is configured on the server. Set COMPILE_API_KEY in Supabase Edge Function Secrets.",
        },
        503,
      );
    }

    const executeCode = (code: string, language: string, stdin: string) =>
      COMPILE_API_KEY
        ? runOnOnlineCompiler(COMPILE_API_KEY, code, language, stdin)
        : runOnPiston(PISTON_API_URL!, PISTON_API_KEY, code, language, stdin);

    const payload = await req.json();
    const code = typeof payload.code === "string" ? payload.code : "";
    const language =
      typeof payload.language === "string" && payload.language.trim()
        ? payload.language.trim().toLowerCase()
        : "javascript";
    const challengeId = typeof payload.challengeId === "string" ? payload.challengeId : undefined;
    const mode: "run" | "submit" =
      payload.mode === "run" ? "run" : challengeId ? "submit" : "run";
    const customStdin = typeof payload.stdin === "string" ? payload.stdin : "";

    if (!code.trim()) {
      return jsonResponse(
        { isValid: false, status: "validation_error", message: "Please write some code first." },
        400,
      );
    }

    if (code.length > MAX_CODE_LENGTH) {
      return jsonResponse(
        { isValid: false, status: "validation_error", message: "Code exceeds maximum allowed length." },
        400,
      );
    }

    // Verify authenticated user when Authorization header is provided
    let userId: string | null = null;
    const authHeader = req.headers.get("Authorization");
    if (authHeader && SUPABASE_URL && SUPABASE_ANON_KEY) {
      const userClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
        global: { headers: { Authorization: authHeader } },
      });
      const { data: userData } = await userClient.auth.getUser();
      userId = userData?.user?.id ?? null;
    }

    // Free-run mode (no grading, just compile & run with optional stdin)
    if (mode === "run" || !challengeId) {
      const outcome = await executeCode(code, language, customStdin);
      return jsonResponse({
        isValid: outcome.ok,
        status: outcome.status,
        stdout: outcome.stdout,
        stderr: outcome.stderr,
        compileStderr: outcome.compileStderr,
        actual: outcome.stdout.trim(),
        executionTimeMs: outcome.executionTimeMs,
        memoryKb: outcome.memoryKb,
        message: outcome.ok ? "Code executed successfully." : outcome.error || "Execution failed.",
      });
    }

    // Submit / grade mode against a challenge
    if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
      return jsonResponse(
        { isValid: false, status: "service_error", message: "Supabase server credentials missing." },
        500,
      );
    }

    const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

    const { data: challenge, error: challengeErr } = await admin
      .from("challenges")
      .select("id, expected_output, xp_reward")
      .eq("id", challengeId)
      .single();

    if (challengeErr || !challenge) {
      return jsonResponse(
        { isValid: false, status: "validation_error", message: "Challenge not found." },
        404,
      );
    }

    // Fetch structured test cases (if any exist); otherwise fall back to challenge.expected_output
    const { data: dbTestCases } = await admin
      .from("challenge_test_cases")
      .select("stdin, expected_stdout, is_hidden, order_index")
      .eq("challenge_id", challengeId)
      .order("order_index", { ascending: true });

    const testCases =
      dbTestCases && dbTestCases.length > 0
        ? dbTestCases.map((tc) => ({
            stdin: tc.stdin ?? "",
            expected: (tc.expected_stdout ?? "").trim(),
            isHidden: Boolean(tc.is_hidden),
          }))
        : [
            {
              stdin: "",
              expected: (challenge.expected_output ?? "").trim(),
              isHidden: false,
            },
          ];

    const testResults: TestCaseResult[] = [];
    let firstFailure: {
      status: string;
      message: string;
      stdout: string;
      stderr: string;
      compileStderr: string;
      expected?: string;
      actual?: string;
      executionTimeMs?: number;
      memoryKb?: number;
    } | null = null;
    let lastStdout = "";
    let maxExecutionTimeMs: number | undefined;
    let maxMemoryKb: number | undefined;

    for (let i = 0; i < testCases.length; i++) {
      const tc = testCases[i];
      const outcome = await executeCode(code, language, tc.stdin);

      lastStdout = outcome.stdout;
      if (outcome.executionTimeMs !== undefined) {
        maxExecutionTimeMs = Math.max(maxExecutionTimeMs ?? 0, outcome.executionTimeMs);
      }
      if (outcome.memoryKb !== undefined) {
        maxMemoryKb = Math.max(maxMemoryKb ?? 0, outcome.memoryKb);
      }

      if (!outcome.ok) {
        testResults.push({
          index: i + 1,
          passed: false,
          isHidden: tc.isHidden,
          error: outcome.error,
        });
        firstFailure = {
          status: outcome.status,
          message: outcome.error || "Execution failed.",
          stdout: outcome.stdout,
          stderr: outcome.stderr,
          compileStderr: outcome.compileStderr,
          expected: tc.isHidden ? undefined : tc.expected,
          actual: tc.isHidden ? undefined : outcome.stdout.trim(),
          executionTimeMs: outcome.executionTimeMs,
          memoryKb: outcome.memoryKb,
        };
        if (
          outcome.status === "compile_error" ||
          outcome.status === "service_error" ||
          outcome.status === "timeout" ||
          outcome.status === "memory_limit"
        ) {
          break;
        }
        continue;
      }

      const actual = outcome.stdout.trim();
      const passed = normalizeOutput(actual) === normalizeOutput(tc.expected);

      testResults.push({
        index: i + 1,
        passed,
        isHidden: tc.isHidden,
        ...(tc.isHidden ? {} : { stdin: tc.stdin, expected: tc.expected, actual }),
      });

      if (!passed && !firstFailure) {
        firstFailure = {
          status: "wrong_answer",
          message: tc.isHidden
            ? `Failed hidden test case #${i + 1}.`
            : "Output did not match expected output.",
          stdout: outcome.stdout,
          stderr: outcome.stderr,
          compileStderr: "",
          expected: tc.isHidden ? undefined : tc.expected,
          actual: tc.isHidden ? undefined : actual,
          executionTimeMs: outcome.executionTimeMs,
          memoryKb: outcome.memoryKb,
        };
      }
    }

    const allPassed = !firstFailure && testResults.every((r) => r.passed);

    // Persist progress & award XP securely on the server when authenticated
    let xpAwarded = 0;
    let alreadyCompleted = false;
    let newXp: number | undefined;
    let newLevel: number | undefined;
    let progressRecord: Record<string, unknown> | null = null;

    if (userId) {
      const { data: existingProgress } = await admin
        .from("user_progress")
        .select("id, status")
        .eq("user_id", userId)
        .eq("challenge_id", challengeId)
        .maybeSingle();

      alreadyCompleted = existingProgress?.status === "completed";

      if (allPassed) {
        const { data: savedProgress } = await admin
          .from("user_progress")
          .upsert(
            {
              user_id: userId,
              challenge_id: challengeId,
              status: "completed",
              submitted_code: code,
              completed_at: new Date().toISOString(),
            },
            { onConflict: "user_id,challenge_id" },
          )
          .select()
          .single();

        progressRecord = savedProgress;

        if (!alreadyCompleted) {
          const { data: profile } = await admin
            .from("profiles")
            .select("xp_points")
            .eq("id", userId)
            .single();

          if (profile) {
            xpAwarded = challenge.xp_reward;
            newXp = Number(profile.xp_points) + xpAwarded;
            newLevel = Math.floor(newXp / 200) + 1;

            await admin
              .from("profiles")
              .update({ xp_points: newXp, current_level: newLevel })
              .eq("id", userId);
          }
        }
      } else if (!alreadyCompleted) {
        await admin.from("user_progress").upsert(
          {
            user_id: userId,
            challenge_id: challengeId,
            status: "attempted",
            submitted_code: code,
          },
          { onConflict: "user_id,challenge_id" },
        );
      }
    }

    if (!allPassed && firstFailure) {
      return jsonResponse({
        isValid: false,
        status: firstFailure.status,
        message: firstFailure.message,
        stdout: firstFailure.stdout,
        stderr: firstFailure.stderr,
        compileStderr: firstFailure.compileStderr,
        expected: firstFailure.expected,
        actual: firstFailure.actual,
        executionTimeMs: firstFailure.executionTimeMs ?? maxExecutionTimeMs,
        memoryKb: firstFailure.memoryKb ?? maxMemoryKb,
        testResults,
      });
    }

    return jsonResponse({
      isValid: true,
      status: "accepted",
      message: "All test cases passed!",
      stdout: lastStdout,
      stderr: "",
      compileStderr: "",
      expected: testCases[0]?.isHidden ? undefined : testCases[0]?.expected,
      actual: lastStdout.trim(),
      executionTimeMs: maxExecutionTimeMs,
      memoryKb: maxMemoryKb,
      testResults,
      alreadyCompleted,
      xpAwarded,
      newXp,
      newLevel,
      progress: progressRecord,
    });
  } catch (e) {
    console.error("execute-code error:", e);
    return jsonResponse(
      {
        isValid: false,
        status: "service_error",
        message: e instanceof Error ? e.message : "Unknown server error.",
      },
      500,
    );
  }
});
