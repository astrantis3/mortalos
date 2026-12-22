import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const repo = "astrantis3/mortalos";
const documents = new Set([
  "README.md", "README.ko.md", "docs/ENGINEERING_REFERENCE.md",
  "agents/codex-protocol-kernel/HANDOFF.md", "agents/codex-protocol-kernel/WORKLOG.md"
]);

// Raw, NUL-delimited Git records. Never trust extension globs or a partial API page.
export function onlyDocuments(raw) {
  const parts = raw.toString("utf8").split("\0");
  if (parts.pop() !== "" || !parts.length || parts.length % 2) return false;
  for (let i = 0; i < parts.length; i += 2) {
    if (!/^:(?:100644 100644 [a-f0-9]{40} [a-f0-9]{40} M|000000 100644 0{40} [a-f0-9]{40} A)$/u.test(parts[i])) return false;
    if (!documents.has(parts[i + 1])) return false;
  }
  return true;
}

export function verifiedBase(data, base) {
  const run = data.workflow_runs?.[0];
  return data.total_count === 1 && data.workflow_runs.length === 1 &&
    run.repository?.full_name === repo && run.head_repository?.full_name === repo &&
    run.path === ".github/workflows/verify.yml" && run.name === "Verify" &&
    run.head_branch === "main" && run.head_sha === base && run.event === "push" &&
    run.status === "completed" && run.conclusion === "success" && Number.isSafeInteger(run.id);
}

export async function classify(env, git, request = fetch) {
  const { CI_BASE: base, CI_HEAD: head, GITHUB_SHA: merge } = env;
  if (env.GITHUB_EVENT_NAME !== "pull_request" || env.GITHUB_REPOSITORY !== repo ||
      env.GITHUB_BASE_REF !== "main" || ![base, head, merge].every(s => /^[a-f0-9]{40}$/u.test(s))) return "full";
  const rev = (...args) => git(...args).toString().trim();
  if (rev("rev-parse", "HEAD") !== merge || rev("show", "-s", "--format=%P", merge) !== `${base} ${head}` ||
      rev("merge-base", base, head) !== base || rev("rev-parse", merge + "^{tree}") !== rev("rev-parse", head + "^{tree}")) return "full";
  if (!onlyDocuments(git("diff", "--raw", "-z", "--no-renames", "--no-abbrev", base, head, "--"))) return "full";

  // Public metadata only. No token, new permissions, PR-supplied URL or mutable cache.
  const url = `https://api.github.com/repos/${repo}/actions/workflows/verify.yml/runs?event=push&branch=main&head_sha=${base}`;
  try {
    const response = await request(url, { redirect: "error", signal: AbortSignal.timeout(10000) });
    if (response.ok) {
      const data = await response.json();
      if (verifiedBase(data, base)) {
        const id = data.workflow_runs[0].id;
        console.log(`Documentation only. Unchanged runtime verified at ${base} by https://github.com/${repo}/actions/runs/${id}`);
        return "docs";
      }
    }
  } catch {
    // Unavailable or rate-limited base evidence must never grant the short path.
  }
  console.log("No unique successful main Verify evidence. Running the full suite.");
  return "full";
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const scope = await classify(process.env, (...args) => execFileSync("git", args, { maxBuffer: 32 * 1024 * 1024 }));
  appendFileSync(process.env.GITHUB_OUTPUT, `scope=${scope}\n`);
}
