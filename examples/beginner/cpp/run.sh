set -eu
cd cpp && ./build/tests TestEcho && ./build/tests TestBdd || exit 1
echo 'cpp Echo and behavior checks passed'
