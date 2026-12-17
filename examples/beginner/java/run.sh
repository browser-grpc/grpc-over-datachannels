set -eu
cd java && java -cp build tests.TestEcho && java -cp build tests.TestBdd || exit 1
echo 'java Echo and behavior checks passed'
