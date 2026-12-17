set -eu
lua lua/tests/main.lua TestEcho && lua lua/tests/main.lua TestBdd || exit 1
echo 'lua Echo and behavior checks passed'
