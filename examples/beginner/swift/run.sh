set -eu
cd swift && ./build/tests TestEcho && ./build/tests TestBdd || exit 1
echo 'swift Echo and behavior checks passed'
