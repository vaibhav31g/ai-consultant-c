import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scraperDir = path.join(root, "services", "scraper");
const python =
  process.platform === "win32"
    ? path.join(scraperDir, ".venv", "Scripts", "python.exe")
    : path.join(scraperDir, ".venv", "bin", "python");

const child = spawn(
  python,
  ["-m", "uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000", "--reload"],
  {
    cwd: scraperDir,
    stdio: "inherit",
  },
);

child.on("exit", (code) => {
  process.exit(code ?? 0);
});

process.on("SIGINT", () => child.kill("SIGINT"));
process.on("SIGTERM", () => child.kill("SIGTERM"));
