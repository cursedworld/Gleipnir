export type Kind = "test" | "build" | "push" | "commit" | "lint" | "types" | "other";
// A zero exit from echo, a pipeline or a different task is not evidence
// that a particular build/test passed. Only recognize direct invocations.
export function category(command: string): Kind {
  const cmd = command.trim().toLowerCase();
  if (/[;&|<>\r\n`]|\$\(/.test(cmd)) return "other";
  if (/--help|--version|--list|--dry-run|--collect-only/.test(cmd)) return "other";
  if (/^git push(?:\s|$)/.test(cmd) && !/--dry-run|\s-n\b/.test(cmd)) return "push";
  if (/^git commit(?:\s|$)/.test(cmd) && !/--dry-run/.test(cmd)) return "commit";
  if (/^test(?:\s|$)|--no-run|--listtests|(?:^|\s)-run(?:\s*=\s*|\s+)['"]?\^\$['"]?(?:\s|$)/.test(cmd)) return "other";
  if (/^node(?:\.exe)?\s+--test(?:\s|$)/.test(cmd)) return "test";
  const stripped = cmd.replace(/^(?:npm|pnpm|yarn|bun|npx)\s+(?:run\s+)?/, "");
  if (
    /^(?:(?:dotnet|cargo|go|bun) test|tests?(?::[\w-]+)?|(?:python(?:3)? -m )?(?:unittest|pytest)|vitest|jest)(?:\s|$)/.test(
      stripped,
    )
  )
    return "test";
  if (/^(?:cmake --build|msbuild \/m:1 \/t:build)(?:\s|$)/.test(cmd)) return "build";
  if (/^(?:(?:dotnet|cargo|go|vite|tauri) )?build(?:\s|$)/.test(stripped)) return "build";
  if (/^(?:type-?check|tsc|cargo check|check)(?:\s|$)/.test(stripped)) return "types";
  if (/^(?:lint|eslint|ruff check)(?:\s|$)/.test(stripped)) return "lint";
  return "other";
}

// Exit 0 alone is insufficient: several runners explicitly allow empty suites.
// Parse summaries only, ignoring e.g. the "Test Files" count in Vitest or verbose per-test lines.
export function testResult(raw: string) {
  const text = raw.replace(/\x1b\[[\d;]*m/g, "");
  const counts: number[] = [];
  const ran = /\bRan (\d+) tests?\b/i.exec(text);
  const skipped = /\bskipped=(\d+)/i.exec(text);
  const xfailed = /\bexpected failures=(\d+)/i.exec(text);
  if (ran && (skipped || xfailed) && Number(ran[1]) <= Number(skipped?.[1] ?? 0) + Number(xfailed?.[1] ?? 0))
    return { counts, state: "empty" } as const;
  let empty = false,
    failed = false,
    goNoTests = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(?:Test Files|Test Suites|Suites)\b/i.test(line)) continue;
    // Skip individual verbose test lines whose titles may contain "1 failed" or "1 passed".
    if (/^\s*(?:✓|✔|×|✗|❯|---\s+(?:PASS|SKIP):|ok\s+\d+\s+-|test\s+(?!result:)\S+\s+\.\.\.\s+(?:ok|ignored)\b)/i.test(line))
      continue;
    if (/\[\s*no tests to run\s*\]|testing:\s*warning:\s*no tests to run/i.test(line)) {
      empty = true;
      goNoTests = true;
      continue;
    }
    if (
      /\b(?:no tests? (?:found|ran|were found|to run|available)|collected 0 items|0 tests? collected|no test files found|no test is available)\b/i.test(
        line,
      )
    )
      empty = true;
    if (/\b[1-9]\d*\s+failed\b|\bfailed:\s*[1-9]|^FAILED \(|test result: FAILED/i.test(line)) failed = true;
    const match =
      /(?:\bRan\s+(\d+) tests?\b|\b(\d+)\s+(?:tests? )?passed\b|^\s*(?:#|ℹ)?\s*pass\s+(\d+)\b|\bPassed:\s*(\d+)\b|\b(\d+)\s+passing\b|^\s*ok\s+\S+\s+(?:[\d.]+s|\(cached\))(?:\s|$))/i.exec(
        line,
      );
    if (match) {
      const n = match.slice(1).find(Boolean);
      if (!n) {
        if (goNoTests) {
          goNoTests = false;
          continue;
        }
        counts.push(-1); // go test does not print totals by default
      } else if (Number(n) > 0) counts.push(Number(n));
      else empty = true;
    }
  }
  // Cargo often reports an empty doctest target after a successful suite.
  if (/\b\d+ skipped\b/i.test(text) && !counts.length) empty = true;
  return {
    counts: counts.filter((n) => n > 0).slice(-32),
    state: failed ? "failed" : counts.length ? "ok" : empty ? "empty" : "unknown",
  } as const;
}
