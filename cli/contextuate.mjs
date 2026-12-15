#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseLinkArgs, printLinkHelp, runLinkAgents } from './link-agents.mjs';
import { parseBudgetArgs, printBudgetHelp, runCheckBudgets } from './check-budgets.mjs';
import { parseDebtArgs, printDebtHelp, runDebtSweep } from './debt-sweep.mjs';
import { parseIndexArgs, printIndexHelp, runIndexRepo } from './index-repo.mjs';
import { parseHooksArgs, printHooksHelp, runHooks } from './hooks.mjs';
import { ensureUserConfig, parseConfigArgs, printConfigHelp, runConfig } from './runtime-config.mjs';
import { parseAgyArgs, printAgyHelp, runAgy } from './agy.mjs';
import { maybeCheckForUpdate } from './update-check.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(pkgRoot, 'package.json'), 'utf8'));

function printMainHelp() {
  console.log(`contextuate v${pkg.version} — Deterministic AI context checks, hooks, and harness adapters

Usage:
  contextuate <command> [options]
  ctxu8 <command> [options]          (short CLI alias)

Commands:
  link-agents    Project .agents/{skills,agents} into harness-specific paths (bans tools:)
  check-budgets  Enforce AGENTS.md, SKILL.md, subagent, and index size/collision budgets
  debt-sweep     Fast (<1s) scan for unlinked workarounds, long switches, mega-files, dup symbols
  index-repo     Generate .cache/codebase_index.md (<= 8 KB) + optional git hooks
  hooks          Install, check, or uninstall per-harness lifecycle hooks (--harness <name>)
  config         View or update ~/.contextuate/config.json (show|get|set|enable|disable)
  agy            Antigravity CLI utilities: Remote Control daemon (restart/update/status/logs) & conversation CRUD

Options:
  --no-update-check  Skip the once-per-version update check for this invocation
  -v, --version      Print version
  -h, --help         Show this help

Run "contextuate <command> --help" for command-specific options.`);
}

const rawArgs = process.argv.slice(2);
const args = rawArgs.filter((arg) => arg !== '--no-update-check');
const cmd = args[0];

try {
  ensureUserConfig();
} catch {}

if (!cmd || cmd === '-h' || cmd === '--help') {
  printMainHelp();
  process.exit(0);
}

if (cmd === '-v' || cmd === '--version') {
  console.log(pkg.version);
  process.exit(0);
}

const rest = args.slice(1);
let exitCode = 0;

try {
  if (cmd === 'link-agents') {
    const parsed = parseLinkArgs(rest);
    if (parsed.help) {
      printLinkHelp();
    } else {
      const res = runLinkAgents(parsed.repo, parsed);
      exitCode = res.ok ? 0 : 1;
    }
  } else if (cmd === 'check-budgets') {
    const parsed = parseBudgetArgs(rest);
    if (parsed.help) {
      printBudgetHelp();
    } else {
      const res = runCheckBudgets(parsed.repo, parsed);
      exitCode = res.ok ? 0 : 1;
    }
  } else if (cmd === 'debt-sweep') {
    const parsed = parseDebtArgs(rest);
    if (parsed.help) {
      printDebtHelp();
    } else {
      const res = runDebtSweep(parsed.repo, parsed);
      exitCode = res.ok ? 0 : 1;
    }
  } else if (cmd === 'index-repo') {
    const parsed = parseIndexArgs(rest);
    if (parsed.help) {
      printIndexHelp();
    } else {
      const res = runIndexRepo(parsed.repo, parsed);
      exitCode = res.ok ? 0 : 1;
    }
  } else if (cmd === 'config') {
    const parsed = parseConfigArgs(rest);
    if (parsed.help) {
      printConfigHelp();
    } else {
      const res = runConfig(parsed);
      if (!res.ok && res.error) console.error(res.error);
      exitCode = res.ok ? 0 : 1;
    }
  } else if (cmd === 'hooks') {
    const parsed = parseHooksArgs(rest);
    if (parsed.help) {
      printHooksHelp();
    } else {
      const res = runHooks(parsed.action, parsed);
      exitCode = res.ok ? 0 : 1;
    }
  } else if (cmd === 'agy') {
    const parsed = parseAgyArgs(rest);
    if (parsed.help) {
      printAgyHelp(parsed.action);
    } else {
      const res = await runAgy(parsed.action, parsed);
      exitCode = res.ok ? 0 : 1;
    }
  } else {
    console.error(`Unknown command "${cmd}". Run "contextuate --help" for usage.`);
    exitCode = 1;
  }
} catch (err) {
  console.error(`contextuate ${cmd} error: ${err.message}`);
  exitCode = 1;
}

await maybeCheckForUpdate({
  currentVersion: pkg.version,
  command: cmd,
  argv: rawArgs,
  pkgRoot,
});
process.exit(exitCode);
