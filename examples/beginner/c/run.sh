set -eu
./c/build/tests TestEcho && ./c/build/tests TestBdd || exit 1
echo 'c Echo and behavior checks passed'
