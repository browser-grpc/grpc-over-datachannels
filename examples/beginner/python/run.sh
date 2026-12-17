set -eu
cd python && python3 -m unittest -v tests.test_echo tests.test_bdd || exit 1
echo 'python Echo and behavior checks passed'
