#!/usr/bin/env bash
#
# Contextuate v3 Global Installer
# Installs @esotech/contextuate globally via npm (requires Node.js >= 26)
#
# Usage:
#   curl -fsSL https://contextuate.md/install.sh | bash
#

set -euo pipefail

RED='\033[0;31m'
GREEN='\033[0;32m'
BLUE='\033[0;34m'
NC='\033[0m'

echo -e "${BLUE}Contextuate v3 Installer${NC}"
echo "========================"

if ! command -v node >/dev/null 2>&1; then
    echo -e "${RED}[ERROR] Node.js is not installed. Please install Node.js >= 26 LTS.${NC}"
    exit 1
fi

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "${NODE_MAJOR}" -lt 26 ]; then
    echo -e "${RED}[ERROR] Node.js >= 26 LTS is required (found v$(node -v)).${NC}"
    exit 1
fi

if ! command -v npm >/dev/null 2>&1; then
    echo -e "${RED}[ERROR] npm is not installed.${NC}"
    exit 1
fi

echo -e "${BLUE}[INFO] Installing @esotech/contextuate globally...${NC}"
npm install -g @esotech/contextuate

echo ""
echo -e "${GREEN}[OK] Installed contextuate v$(contextuate --version) (short alias: ctxu8)${NC}"
echo ""
echo "Next steps:"
echo "  contextuate check-budgets                      # enforce AGENTS.md & SKILL.md budgets"
echo "  contextuate link-agents                        # project .agents/ to all harnesses"
echo "  contextuate hooks install --harness antigravity # install PreInvocation session-guard"
echo "  contextuate index-repo --install-hook          # generate .cache/codebase_index.md"
echo ""
echo "Documentation: https://contextuate.md"
