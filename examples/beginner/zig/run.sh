set -eu
cd zig && ./build/bin/tests TestEcho && ./build/bin/tests TestBdd || exit 1
echo 'zig Echo and behavior checks passed'
