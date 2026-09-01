import { copyFileSync, existsSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scraperDir = path.join(root, "services", "scraper");
const venvDir = path.join(scraperDir, ".venv");
const envExample = path.join(root, "apps", "web", ".env.example");
const envLocal = path.join(root, "apps", "web", ".env.local");

function venvPython() {
  return process.platform === "win32"
    ? path.join(venvDir, "Scripts", "python.exe")
    : path.join(venvDir, "bin", "python");
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    stdio: "inherit",
    ...options,
  });

  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

console.log("Setting up AI Consultant...\n");

if (!existsSync(venvDir)) {
  console.log("Creating Python virtual environment...");
  run(process.platform === "win32" ? "python" : "python3", ["-m", "venv", ".venv"], {
    cwd: scraperDir,
  });
}

console.log("Installing Python dependencies...");
run(venvPython(), ["-m", "pip", "install", "-q", "-r", "requirements.txt"], {
  cwd: scraperDir,
});

if (!existsSync(envLocal) && existsSync(envExample)) {
  copyFileSync(envExample, envLocal);
  console.log("\nCreated apps/web/.env.local from .env.example.");
  console.log("Add your GOOGLE_GENERATIVE_AI_API_KEY before using chat features.\n");
}

console.log("Setup complete.\n");
