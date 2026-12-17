set -eu
cd rust && cargo test --locked --test echo_e2e --test bdd || exit 1
echo 'rust Echo and behavior checks passed'
