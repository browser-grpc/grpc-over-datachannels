set -eu
java -cp scala/build/tests.jar:/usr/local/scala3/lib/scala3-library_3-3.3.6.jar:/usr/local/scala3/lib/scala-library-2.13.16.jar tests.Main TestEcho && java -cp scala/build/tests.jar:/usr/local/scala3/lib/scala3-library_3-3.3.6.jar:/usr/local/scala3/lib/scala-library-2.13.16.jar tests.Main TestBdd || exit 1
echo 'scala Echo and behavior checks passed'
