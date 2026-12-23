// Git steps for this task's worktree: fast-forward onto main, then commit the WanGP integration.
const { execFileSync } = require("node:child_process");

const run = (...args) => {
  try {
    return execFileSync("git", args, { cwd: __dirname + "/..", encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch (error) {
    return `ERROR ${error.status}: ${String(error.stderr || error.stdout || error.message).trim()}`;
  }
};

const step = process.argv[2];
if (step === "ff") {
  console.log(run("merge", "--ff-only", "main"));
  console.log(run("log", "--oneline", "-1"));
  console.log(run("status", "--short"));
} else if (step === "commit") {
  console.log(run("add", "-A"));
  console.log(run("commit", "-m", process.argv[3] ?? "WanGP", "-m", process.argv[4] ?? ""));
  console.log(run("log", "--oneline", "-1"));
  console.log(run("status", "--short"));
} else {
  console.log(run("status", "--short"));
}
