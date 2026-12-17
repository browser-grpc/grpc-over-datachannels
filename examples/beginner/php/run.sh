set -eu
php php/tests/main.php TestEcho && php php/tests/main.php TestBdd || exit 1
echo 'php Echo and behavior checks passed'
