import { execFileSync } from "node:child_process";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Only the no-Git file-deployment fallback needs a source revision. A linked
// Git checkout already contains its own revision and never downloads anything.
const sourceRevision = "019539144b418b693a1c7f9dd1c1863838ba8d12";
const sourceArchive = `https://codeload.github.com/Panelv4/OPS-prod/tar.gz/${sourceRevision}`;

async function exists(file) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

async function fetchSource() {
  const temp = await mkdtemp(path.join(tmpdir(), "opspilot-vercel-"));
  try {
    const archive = path.join(temp, "source.tar.gz");
    execFileSync("curl", [
      "--fail", "--silent", "--show-error", "--location", "--retry", "3",
      "--retry-delay", "1", "--max-time", "60", "--proto", "=https",
      "--proto-redir", "=https", "--output", archive, sourceArchive,
    ], { stdio: "inherit" });
    execFileSync("tar", ["-xzf", archive, "--strip-components=1", "-C", root], {
      stdio: "inherit",
    });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

if (!(await exists(path.join(root, "src", "app", "layout.tsx")))) {
  await fetchSource();
}

execFileSync(process.platform === "win32" ? "npm.cmd" : "npm", ["ci", "--no-audit", "--no-fund"], {
  cwd: root,
  stdio: "inherit",
});
