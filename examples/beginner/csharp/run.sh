set -eu
cd csharp && dotnet run --project tests --no-build -- TestEcho && dotnet run --project tests --no-build -- TestBdd || exit 1
echo 'csharp Echo and behavior checks passed'
