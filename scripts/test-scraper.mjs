import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scraperDir = path.join(root, "services", "scraper");
const python =
  process.platform === "win32"
    ? path.join(scraperDir, ".venv", "Scripts", "python.exe")
    : path.join(scraperDir, ".venv", "bin", "python");

const result = spawnSync(
  python,
  ["-m", "unittest", "discover", "-s", "tests", "-p", "test_*.py"],
  {
    cwd: scraperDir,
    stdio: "inherit",
  },
);

process.exit(result.status ?? 1);
