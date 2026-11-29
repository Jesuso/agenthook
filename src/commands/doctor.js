// `agenthook doctor` — preflight a profile before you trust it. Loads the config,
// then checks the things that silently break a run: missing token, repoPath not a
// git repo, agent/tunnel binaries absent, port already taken, ingress misconfigured.
// Multi-repo profiles also get routing lints; ⚠ warnings print but don't fail the run.
// (Duplicate repo ids / paths / route keys and >1 default are already fatal in loadConfig.)
// `--fix` applies the safe, local, idempotent fixes a ✗/⚠ check carries, then re-checks.
// The checks themselves live in src/doctor/, split by domain — this is just the entry point.
import { loadConfig } from "../config/load.js";
import { runChecks, applyFixes, report } from "../doctor/run.js";

/** @param {any} args */
export async function doctor(args) {
  const cfg = loadConfig({ configPath: args.config }); // throws (and surfaces unset ${VARs}) if broken
  if (args.fix) {
    await applyFixes(await runChecks(cfg), { dryRun: !!args["dry-run"] });
    if (args["dry-run"]) return;
    console.log("");
  }
  if (report(await runChecks(cfg), { hint: !args.fix })) process.exitCode = 1;
}
