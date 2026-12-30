import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

const project = "mortalos-r2-" + randomBytes(6).toString("hex");
const path = fileURLToPath(new URL("compose.yaml", import.meta.url));
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
if (git("status", "--porcelain")) throw new Error("Use a clean, committed pilot revision");
process.env.MORTALOS_SOURCE_COMMIT = git("rev-parse", "HEAD");
process.env.MORTALOS_SOURCE_TREE = git("rev-parse", "HEAD^{tree}");
function compose(...args) {
  const result = spawnSync("docker", ["compose", "-p", project, "-f", path, ...args], {
    stdio: "inherit", timeout: 900000
  });
  if (result.status !== 0) throw new Error("Pilot compose command failed: " + args[0]);
}

try {
  compose("build", "runner");
  compose("up", "--no-build", "-d", "a", "b", "lan");
  compose("run", "--rm", "--use-aliases", "--no-deps", "runner");
  compose("run", "--rm", "--no-deps", "verifier");
} finally {
  compose("down", "--volumes", "--rmi", "all");
}
