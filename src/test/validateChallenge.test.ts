import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  normalizeCode,
  toPistonLanguage,
  validateChallengeDetailed,
} from '@/lib/validateChallenge';

vi.mock('@/integrations/supabase/client', () => ({
  supabase: {
    auth: {
      getSession: vi.fn().mockResolvedValue({
        data: { session: { access_token: 'test-jwt-token' } },
      }),
    },
  },
}));

describe('validateChallenge utilities', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('maps platform languages to self-hosted Piston runtimes and filenames', () => {
    expect(toPistonLanguage('javascript')).toEqual({ runtime: 'node', filename: 'main.js' });
    expect(toPistonLanguage('python')).toEqual({ runtime: 'python', filename: 'main.py' });
    expect(toPistonLanguage('cpp')).toEqual({ runtime: 'gcc', filename: 'main.cpp' });
    expect(toPistonLanguage('c#')).toEqual({ runtime: 'csharp.net', filename: 'Program.cs' });
    expect(toPistonLanguage('java')).toEqual({ runtime: 'java', filename: 'Main.java' });
  });

  it('normalizes code by stripping comments, whitespace, and semicolons', () => {
    expect(normalizeCode('// comment\nconsole.log("Hi");')).toBe('console.log("hi")');
  });

  it('rejects empty code without calling backend', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const result = await validateChallengeDetailed('   ', {
      challengeId: 'ch-1',
      language: 'python',
      expectedOutput: '42',
    });
    expect(result.isValid).toBe(false);
    expect(result.status).toBe('validation_error');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('validates HTML markup locally using DOMParser', async () => {
    const ok = await validateChallengeDetailed('<div class="card"><h1>Hello</h1></div>', {
      language: 'html',
      expectedOutput: '<div class="card"><h1>Title</h1></div>',
    });
    expect(ok.isValid).toBe(true);

    const missing = await validateChallengeDetailed('<div><p>Hello</p></div>', {
      language: 'html',
      expectedOutput: '<div class="card"><h1>Title</h1></div>',
    });
    expect(missing.isValid).toBe(false);
    expect(missing.status).toBe('wrong_answer');
  });

  it('calls execute-code Edge Function and surfaces server-graded XP & compile errors', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          isValid: true,
          status: 'accepted',
          message: 'All test cases passed!',
          stdout: '42\n',
          actual: '42',
          expected: '42',
          xpAwarded: 50,
          alreadyCompleted: false,
          testResults: [{ index: 1, passed: true, isHidden: false }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const result = await validateChallengeDetailed('print(42)', {
      challengeId: 'ch-1',
      language: 'python',
      expectedOutput: '42',
    });

    expect(result.isValid).toBe(true);
    expect(result.serverGraded).toBe(true);
    expect(result.xpAwarded).toBe(50);
    expect(result.actual).toBe('42');

    // Now simulate a C++ compilation error
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          isValid: false,
          status: 'compile_error',
          message: 'error: expected ; before return',
          compileStderr: 'main.cpp:4:3: error: expected ; before return',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const compileFail = await validateChallengeDetailed('int main() { return 0 }', {
      challengeId: 'ch-2',
      language: 'cpp',
      expectedOutput: '0',
    });

    expect(compileFail.isValid).toBe(false);
    expect(compileFail.status).toBe('compile_error');
    expect(compileFail.compileStderr).toContain('expected ;');
  });

  it('forwards executionTimeMs, memoryKb, timeout, and memory_limit statuses', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          isValid: true,
          status: 'accepted',
          message: 'All test cases passed!',
          stdout: 'Hello\n',
          actual: 'Hello',
          expected: 'Hello',
          executionTimeMs: 25,
          memoryKb: 8192,
          xpAwarded: 50,
          alreadyCompleted: false,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const ok = await validateChallengeDetailed('print("Hello")', {
      challengeId: 'ch-3',
      language: 'python',
      expectedOutput: 'Hello',
    });

    expect(ok.isValid).toBe(true);
    expect(ok.executionTimeMs).toBe(25);
    expect(ok.memoryKb).toBe(8192);

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          isValid: false,
          status: 'timeout',
          message: 'Execution timed out. Check for infinite loops.',
          executionTimeMs: 5000,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const timedOut = await validateChallengeDetailed('while True: pass', {
      challengeId: 'ch-4',
      language: 'python',
      expectedOutput: 'done',
    });

    expect(timedOut.isValid).toBe(false);
    expect(timedOut.status).toBe('timeout');
    expect(timedOut.executionTimeMs).toBe(5000);

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          isValid: false,
          status: 'memory_limit',
          message: 'Memory limit exceeded.',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const oom = await validateChallengeDetailed('a = [0] * (10**9)', {
      challengeId: 'ch-5',
      language: 'python',
      expectedOutput: 'done',
    });

    expect(oom.isValid).toBe(false);
    expect(oom.status).toBe('memory_limit');
  });
});
