import { existsSync } from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const webDir = path.join(root, "apps", "web");

const nextCandidates = [
  path.join(webDir, "node_modules", ".bin", "next"),
  path.join(root, "node_modules", ".bin", "next"),
];

const nextBin = nextCandidates.find((candidate) => existsSync(candidate));

if (!nextBin) {
  console.error("Next.js binary not found. Run npm install from the repository root.");
  process.exit(1);
}

const child = spawn(nextBin, ["dev"], {
  cwd: webDir,
  stdio: "inherit",
  env: process.env,
});

child.on("exit", (code) => {
  process.exit(code ?? 0);
});

process.on("SIGINT", () => child.kill("SIGINT"));
process.on("SIGTERM", () => child.kill("SIGTERM"));
