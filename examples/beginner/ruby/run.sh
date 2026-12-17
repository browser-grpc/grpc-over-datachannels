set -eu
ruby ruby/tests/main.rb TestEcho && ruby ruby/tests/main.rb TestBdd || exit 1
echo 'ruby Echo and behavior checks passed'
