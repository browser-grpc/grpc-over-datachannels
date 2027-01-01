import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function checkKits(page) {
  await page.click("#pair-kit summary");
  const download = async (button, test) => {
    const cwd = mkdtempSync(join(tmpdir(), "echo-"));
    try {
      const [dl] = await Promise.all([page.waitForEvent("download"), page.click(button)]);
      execFileSync("unzip", ["-q", await dl.path()], { cwd });
      await test(cwd);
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
  await download("#lab-download", async cwd => {
    // Serve only the extracted archive. The generator host must not
    // mask a missing transitive ES module in a user's download.
    const lab = await page.context().browser().newPage();
    const files = new Set(readdirSync(cwd,{recursive:true}));
    const missing = [];
    try {
      await lab.route("**/*", route => {
        const path = new URL(route.request().url()).pathname.slice(1);
        if (files.has(path)) return route.fulfill({path:join(cwd,path)});
        missing.push(path);
        return route.fulfill({status:404});
      });
      await lab.goto("http://127.0.0.1/lab.html");
      assert.deepEqual(missing,[]);
      assert.ok(await lab.locator("#connect").evaluate(button => typeof button.onclick === "function"),
        "standalone lab did not initialize");
    } finally {
      await lab.close();
    }
  });
}
