

import { instantiate } from './echo_kotlin_native.uninstantiated.mjs';


const exports = (await instantiate({

})).exports;

export const {
bindRustControl,
runEchoClientNative,
runEchoClientTracingNative,
runEchoServerNative,
runEchoServerTracingNative,
runEchoTracingNative,
memory,
_initialize
} = exports


