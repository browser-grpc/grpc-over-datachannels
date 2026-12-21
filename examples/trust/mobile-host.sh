# Invoked by mobile.mjs on the simulator host. EOF releases this run's resources.
set -euo pipefail
platform=$1
device=$2
url=$3
port=$4
if [[ $platform == ios ]]; then
  sim=(xcrun simctl)
  if [[ -n ${MOBILE_SIMCTL:-} ]]; then sim=("$MOBILE_SIMCTL"); fi
  if [[ $7 == boot ]]; then
    "${sim[@]}" boot "$device" </dev/null
    trap '"${sim[@]}" shutdown "$device" </dev/null' EXIT
    "${sim[@]}" bootstatus "$device" </dev/null
  fi
  "${sim[@]}" openurl "$device" "$url" </dev/null
else
  export ANDROID_HOME="${5:-${ANDROID_HOME:-$HOME/Library/Android/sdk}}"
  if [[ -n $6 ]]; then export ANDROID_AVD_HOME="$6"; fi
  export PATH="$ANDROID_HOME/platform-tools:$ANDROID_HOME/emulator:$PATH"
  command -v adb >/dev/null || { echo "Set MOBILE_SDK to the host Android SDK path" >&2; exit 1; }
  pid=
  mapped=
  monitor=
  stage="selecting emulator"
  cleanup() {
    local status=$?
    if [[ $status != 0 ]]; then echo "Android host failed while $stage (exit $status)" >&2; fi
    if [[ -n $monitor ]]; then kill "$monitor" 2>/dev/null || true; wait "$monitor" || true; fi
    if [[ -n $mapped ]]; then adb -s "$serial" reverse --remove "tcp:$port" || status=1; fi
    if [[ -n $pid ]]; then
      kill "$pid" 2>/dev/null || true
      wait "$pid" || true
    fi
    exit "$status"
  }
  trap cleanup EXIT
  if [[ -n $device ]]; then
    # A dedicated port keeps this run away from existing emulators and phones.
    serial=emulator-5584
    if adb devices | grep -q "^$serial[[:space:]]"; then
      echo "$serial already in use" >&2
      exit 1
    fi
    stage="booting emulator"
    extra=(-no-snapshot)
    if [[ ${9:-} == signed-out ]]; then extra+=(-read-only); fi
    emulator -avd "$device" "${extra[@]}" -port 5584 -no-window -no-audio -no-boot-anim \
      -no-metrics -gpu swiftshader -memory 2048 -cores 2 </dev/null >&2 &
    pid=$!
    for ((i=0; i<120; i++)); do
      kill -0 "$pid" || exit 1
      if [[ $(adb -s "$serial" shell -n getprop sys.boot_completed 2>/dev/null) == 1 ]]; then break; fi
      sleep 1
    done
    [[ $i -lt 120 ]] || { echo "Android boot timed out" >&2; exit 1; }
    if [[ ${9:-} == signed-out ]]; then
      stage="checking signed-out Android test profile"
      adb -s "$serial" shell -n dumpsys account | grep -E '^[[:space:]]*Accounts: 0[[:space:]]*$' >/dev/null
    fi
  else
    serial=$(adb devices | awk '/^emulator-[0-9]+[[:space:]]+device$/ {print $1}')
    [[ $serial =~ ^emulator-[0-9]+$ ]] || { echo "Boot one emulator or set MOBILE_AVD" >&2; exit 1; }
  fi
  stage="mapping browser port"
  adb -s "$serial" reverse --no-rebind "tcp:$port" "tcp:$port"
  mapped=yes
  echo "Android $(adb -s "$serial" shell -n getprop ro.build.version.release)"
  launch_chrome() {
    adb -s "$serial" shell -n am start -W -a android.intent.action.VIEW -d "$url" com.android.chrome >/dev/null
  }
  stage="starting Chrome"
  # After a cold boot, Activity Manager can reject the first start.
  # Retry only a failed command. Navigation after success is host-controlled.
  if ! launch_chrome; then
    echo "Android rejected the Chrome start command, retrying once" >&2
    sleep 1
    launch_chrome
  fi
  if [[ ${8:-} == profile ]]; then
    # Sum proportional set sizes reported for Chrome and its child processes.
    (
      while true; do
        adb -s "$serial" shell -n dumpsys meminfo -s --package com.android.chrome |
          awk '/TOTAL PSS:/ {sum+=$3; n++} END {if(n) print "pss",sum,n}'
        sleep 1
      done
    ) </dev/null &
    monitor=$!
  fi
fi
echo ready
if read -r command && [[ $platform == android && $command == reopen ]]; then
  stage="reopening Chrome"
  echo "Retrying initial Chrome navigation" >&2
  launch_chrome
  read -r _ || true
fi
