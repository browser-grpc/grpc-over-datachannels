set -eu
cd dart && ./build/tests TestEcho && ./build/tests TestBdd || exit 1
echo 'dart Echo and behavior checks passed'
