set -eu
node js/examples/echo_demo.js && node --test js/test/bdd.test.js || exit 1
echo 'js Echo and behavior checks passed'
