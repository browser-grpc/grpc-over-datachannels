import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export function buildGoServer() {
  const cwd = fileURLToPath(new URL("../go/", import.meta.url));
  const bin = join(cwd, "build", "rendezvous_server");
  execFileSync("go", ["build", "-o", bin, "./cmd/rendezvous_server"], {
    cwd,
    stdio: "inherit",
    env: { ...process.env, GOFLAGS: "-buildvcs=false" },
  });
  return bin;
}

export async function firstStdoutLine(proc, timeoutMs = 120000) {
  let buf = "";
  let timer, onData, onExit, onError;
  try {
    return await new Promise((resolve, reject) => {
      onData = (chunk) => {
        buf += chunk;
        const at = buf.indexOf("\n");
        if (at >= 0) resolve(buf.slice(0, at));
      };
      onExit = (code) => reject(new Error(`server exited early (${code}): ${buf}`));
      onError = reject;
      proc.stdout.on("data", onData);
      proc.once("exit", onExit);
      proc.once("error", onError);
      timer = setTimeout(() => reject(new Error(`server printed no descriptor: ${buf}`)), timeoutMs);
    });
  } finally {
    clearTimeout(timer);
    proc.stdout.off("data", onData);
    proc.off("exit", onExit);
    proc.off("error", onError);
  }
}
