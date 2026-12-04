#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseLinkArgs, printLinkHelp, runLinkAgents } from './link-agents.mjs';
import { parseBudgetArgs, printBudgetHelp, runCheckBudgets } from './check-budgets.mjs';
import { parseDebtArgs, printDebtHelp, runDebtSweep } from './debt-sweep.mjs';
import { parseIndexArgs, printIndexHelp, runIndexRepo } from './index-repo.mjs';
import { parseHooksArgs, printHooksHelp, runHooks } from './hooks.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'package.json'), 'utf8'));

function printMainHelp() {
  console.log(`contextuate v${pkg.version} — Deterministic AI context checks, hooks, and harness adapters

Usage:
  contextuate <command> [options]

Commands:
  link-agents    Project .agents/{skills,agents} into harness-specific paths (bans tools:)
  check-budgets  Enforce AGENTS.md, SKILL.md, subagent, and index size/collision budgets
  debt-sweep     Fast (<1s) scan for unlinked workarounds, long switches, mega-files, dup symbols
  index-repo     Generate .cache/codebase_index.md (<= 8 KB) + optional git hooks
  hooks          Install, check, or uninstall per-harness lifecycle hooks (--harness <name>)

Options:
  -v, --version  Print version
  -h, --help     Show this help

Run "contextuate <command> --help" for command-specific options.`);
}

const args = process.argv.slice(2);
const cmd = args[0];

if (!cmd || cmd === '-h' || cmd === '--help') {
  printMainHelp();
  process.exit(0);
}

if (cmd === '-v' || cmd === '--version') {
  console.log(pkg.version);
  process.exit(0);
}

const rest = args.slice(1);

try {
  if (cmd === 'link-agents') {
    const parsed = parseLinkArgs(rest);
    if (parsed.help) {
      printLinkHelp();
      process.exit(0);
    }
    const res = runLinkAgents(parsed.repo, parsed);
    process.exit(res.ok ? 0 : 1);
  }

  if (cmd === 'check-budgets') {
    const parsed = parseBudgetArgs(rest);
    if (parsed.help) {
      printBudgetHelp();
      process.exit(0);
    }
    const res = runCheckBudgets(parsed.repo, parsed);
    process.exit(res.ok ? 0 : 1);
  }

  if (cmd === 'debt-sweep') {
    const parsed = parseDebtArgs(rest);
    if (parsed.help) {
      printDebtHelp();
      process.exit(0);
    }
    const res = runDebtSweep(parsed.repo, parsed);
    process.exit(res.ok ? 0 : 1);
  }

  if (cmd === 'index-repo') {
    const parsed = parseIndexArgs(rest);
    if (parsed.help) {
      printIndexHelp();
      process.exit(0);
    }
    const res = runIndexRepo(parsed.repo, parsed);
    process.exit(res.ok ? 0 : 1);
  }

  if (cmd === 'hooks') {
    const parsed = parseHooksArgs(rest);
    if (parsed.help) {
      printHooksHelp();
      process.exit(0);
    }
    const res = runHooks(parsed.action, parsed);
    process.exit(res.ok ? 0 : 1);
  }

  console.error(`Unknown command "${cmd}". Run "contextuate --help" for usage.`);
  process.exit(1);
} catch (err) {
  console.error(`contextuate ${cmd} error: ${err.message}`);
  process.exit(1);
}
