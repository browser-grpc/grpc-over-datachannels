set -eu
cd go && go test -v -run '^(TestEchoAllShapesLoopback|TestBdd)$' . || exit 1
echo 'go Echo and behavior checks passed'
