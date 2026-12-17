set -eu
java -jar kotlin/build/tests.jar TestEcho && java -jar kotlin/build/tests.jar TestBdd || exit 1
echo 'kotlin Echo and behavior checks passed'
