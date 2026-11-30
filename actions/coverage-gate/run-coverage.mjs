import { execSync, spawnSync } from "child_process";
import fs from "fs";
import path from "path";

const THRESHOLD = Number(process.env.COVERAGE_THRESHOLD || "70");
const MARKER = "<!-- vnmb-coverage-gate -->";

function run(cmd, args, opts = {}) {
  console.log(`> ${cmd} ${args.join(" ")}`);
  return spawnSync(cmd, args, { stdio: "inherit", shell: process.platform === "win32", ...opts });
}

function detectVitestCoveragePkg() {
  try {
    const vitestPkg = JSON.parse(fs.readFileSync(path.join("node_modules", "vitest", "package.json"), "utf8"));
    const major = String(vitestPkg.version || "").split(".")[0];
    if (major && /^\d+$/.test(major)) return `@vitest/coverage-v8@${major}`;
  } catch {}
  return "@vitest/coverage-v8";
}

function runTestsWithCoverage() {
  if (fs.existsSync("package.json")) {
    const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
    const testScript = pkg.scripts?.test || "";
    const allDeps = { ...pkg.dependencies, ...pkg.devDependencies };

    if (!testScript || testScript.includes("no test specified")) {
      return { executed: false, passed: false, reason: "Nenhum script de teste configurado no package.json." };
    }

    if (testScript.includes("jest") || allDeps.jest) {
      const res = run("npx", ["jest", "--coverage", "--coverageReporters=json-summary", "--coverageReporters=text"]);
      return { executed: true, passed: res.status === 0, runner: "Jest" };
    }

    if (testScript.includes("vitest") || allDeps.vitest) {
      if (!allDeps["@vitest/coverage-v8"] && !fs.existsSync(path.join("node_modules", "@vitest", "coverage-v8"))) {
        const covPkg = detectVitestCoveragePkg();
        run("npm", ["install", "--no-save", "--legacy-peer-deps", covPkg]);
      }
      const res = run("npx", [
        "vitest",
        "run",
        "--coverage",
        "--coverage.reporter=json-summary",
        "--coverage.reporter=text",
      ]);
      return { executed: true, passed: res.status === 0, runner: "Vitest" };
    }

    // Fallback for node --test, tsx --test, mocha, etc. via c8
    const res = run("npx", ["--yes", "c8", "--reporter=json-summary", "--reporter=text", "npm", "test"]);
    return { executed: true, passed: res.status === 0, runner: "Node/c8" };
  }

  if (fs.existsSync("requirements.txt") || fs.existsSync("pyproject.toml") || fs.existsSync("pytest.ini")) {
    run("python", ["-m", "pip", "install", "-q", "pytest-cov"]);
    fs.mkdirSync("coverage", { recursive: true });
    const res = run("pytest", [
      "--cov=.",
      "--cov-report=json:coverage/coverage-summary-py.json",
      "--cov-report=term-missing",
    ]);
    return { executed: true, passed: res.status === 0, runner: "Pytest" };
  }

  return { executed: false, passed: false, reason: "Projeto sem package.json ou configuração Python detectada." };
}

function readCoverageMetrics() {
  const istanbulPath = path.join("coverage", "coverage-summary.json");
  if (fs.existsSync(istanbulPath)) {
    const data = JSON.parse(fs.readFileSync(istanbulPath, "utf8"));
    const t = data.total || {};
    return {
      lines: t.lines || { pct: 0, covered: 0, total: 0 },
      statements: t.statements || { pct: 0, covered: 0, total: 0 },
      branches: t.branches || { pct: 0, covered: 0, total: 0 },
      functions: t.functions || { pct: 0, covered: 0, total: 0 },
    };
  }

  const pyPath = path.join("coverage", "coverage-summary-py.json");
  if (fs.existsSync(pyPath)) {
    const data = JSON.parse(fs.readFileSync(pyPath, "utf8"));
    const t = data.totals || {};
    const pct = Number((t.percent_covered || 0).toFixed(2));
    return {
      lines: { pct, covered: t.covered_lines || 0, total: t.num_statements || 0 },
      statements: { pct, covered: t.covered_lines || 0, total: t.num_statements || 0 },
      branches: {
        pct: t.num_branches ? Number(((t.covered_branches / t.num_branches) * 100).toFixed(2)) : 100,
        covered: t.covered_branches || 0,
        total: t.num_branches || 0,
      },
      functions: null,
    };
  }

  return null;
}

function buildMarkdownReport({ runner, passedTests, metrics, reason }) {
  if (!metrics) {
    return [
      MARKER,
      `### ❌ Quality Gate — Cobertura de Testes (Mínimo: ${THRESHOLD}%)`,
      "",
      `**Status:** Reprovado`,
      `**Motivo:** ${reason || "Não foi possível gerar o relatório de cobertura."}`,
    ].join("\n");
  }

  const mainPct = Number(metrics.lines.pct || 0);
  const okCoverage = mainPct >= THRESHOLD;
  const icon = okCoverage && passedTests ? "✅" : "❌";
  const statusText = !passedTests
    ? "Testes falharam"
    : okCoverage
    ? `Aprovado (${mainPct}% >= ${THRESHOLD}%)`
    : `Insuficiente (${mainPct}% < ${THRESHOLD}%)`;

  const rows = [
    `| Linhas (Lines) | **${metrics.lines.pct}%** | ${metrics.lines.covered}/${metrics.lines.total} | ${metrics.lines.pct >= THRESHOLD ? "✅" : "❌"} |`,
    `| Statements | **${metrics.statements.pct}%** | ${metrics.statements.covered}/${metrics.statements.total} | ${metrics.statements.pct >= THRESHOLD ? "✅" : "ℹ️"} |`,
    `| Branches | **${metrics.branches.pct}%** | ${metrics.branches.covered}/${metrics.branches.total} | ℹ️ |`,
  ];
  if (metrics.functions) {
    rows.push(`| Funções | **${metrics.functions.pct}%** | ${metrics.functions.covered}/${metrics.functions.total} | ℹ️ |`);
  }

  return [
    MARKER,
    `### ${icon} Quality Gate — Cobertura de Testes (${runner})`,
    "",
    `- **Status:** ${statusText}`,
    `- **Meta mínima:** ${THRESHOLD}%`,
    "",
    "| Métrica | Cobertura | Cobertos / Total | Meta |",
    "| :--- | :---: | :---: | :---: |",
    ...rows,
  ].join("\n");
}

async function upsertPrComment(body) {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY;
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!token || !repo || !eventPath || !fs.existsSync(eventPath)) return;

  const ev = JSON.parse(fs.readFileSync(eventPath, "utf8"));
  const prNumber = ev.pull_request?.number;
  if (!prNumber) return;

  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "vnmb-coverage-gate",
    "Content-Type": "application/json",
  };

  const listUrl = `https://api.github.com/repos/${repo}/issues/${prNumber}/comments?per_page=100`;
  const listRes = await fetch(listUrl, { headers });
  if (listRes.ok) {
    const comments = await listRes.json();
    const existing = comments.find((c) => c.body && c.body.includes(MARKER));
    if (existing) {
      await fetch(`https://api.github.com/repos/${repo}/issues/comments/${existing.id}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ body }),
      });
      return;
    }
  }

  await fetch(`https://api.github.com/repos/${repo}/issues/${prNumber}/comments`, {
    method: "POST",
    headers,
    body: JSON.stringify({ body }),
  });
}

async function main() {
  const runInfo = runTestsWithCoverage();
  const metrics = runInfo.executed ? readCoverageMetrics() : null;
  const markdown = buildMarkdownReport({
    runner: runInfo.runner || "N/A",
    passedTests: runInfo.passed,
    metrics,
    reason: runInfo.reason,
  });

  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown + "\n", "utf8");
  }

  try {
    await upsertPrComment(markdown);
  } catch (err) {
    console.warn("Aviso ao comentar no PR:", err.message);
  }

  if (!runInfo.passed) {
    console.error("❌ Testes falharam ou não foram executados.");
    process.exit(1);
  }

  if (!metrics) {
    console.error("❌ Relatório de cobertura não encontrado.");
    process.exit(1);
  }

  const pct = Number(metrics.lines.pct || 0);
  if (pct < THRESHOLD) {
    console.error(`❌ Cobertura de linhas (${pct}%) está abaixo do mínimo exigido (${THRESHOLD}%).`);
    process.exit(1);
  }

  console.log(`✅ Cobertura aprovada: ${pct}% (mínimo: ${THRESHOLD}%).`);
}

main();
