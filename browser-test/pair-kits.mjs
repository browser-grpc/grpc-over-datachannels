import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function checkKits(page) {
  await page.click("#pair-kit summary");
  const download = async (button, test) => {
    const cwd = mkdtempSync(join(tmpdir(), "echo-"));
    try {
      const [dl] = await Promise.all([page.waitForEvent("download"), page.click(button)]);
      execFileSync("unzip", ["-q", await dl.path()], { cwd });
      test(cwd);
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  };
  for (const client of ["js", "python", "ruby", "php"]) {
    await page.selectOption("#pair-client", client);
    for (const server of ["python", "ruby", "php"]) {
      await page.selectOption("#pair-server", server);
      await download("#pair-download", cwd => {
        execFileSync(process.execPath, ["run.mjs"], { cwd, timeout: 20000, stdio: "pipe" });
        console.log(client, "→", server, "OK");
      });
    }
  }
  await download("#lab-download", cwd => {
    for (const path of ["lab.html", "lab.mjs", "gen/echo_pb.js", "assets/runtime/js/channel.js"]) {
      assert.ok(existsSync(join(cwd, path)), path);
    }
  });
}
