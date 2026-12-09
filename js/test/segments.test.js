import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";

// In the private tree the browser generators live at
// webapp/gen/generators.js; the public export (releasegen) drops
// webapp/ and ships the same file at js/plugin/gen/generators.js.
const generatorsUrl = existsSync(
  new URL("../../webapp/gen/generators.js", import.meta.url),
)
  ? "../../webapp/gen/generators.js"
  : "../plugin/gen/generators.js";
const { validateSegmentProgram, validateSegmentPrograms } =
  await import(generatorsUrl);

test("all serialized segment programs validate", () => {
  assert.equal(validateSegmentPrograms(), true);
});

test("well-formed ad-hoc program validates", () => {
  assert.equal(
    validateSegmentProgram(
      ["x", ["fmt", "~a", ["ref", "name"]], ["when", ["ref", "name"], "y"]],
      "okProg",
    ),
    true,
  );
});

test("unknown operator names program and segment path", () => {
  assert.throws(
    () => validateSegmentProgram(["a", ["bogus-op", ["ref", "name"]]], "myProg"),
    (e) => e.message.includes("myProg") && e.message.includes("bogus-op")
      && e.message.includes("at segment 1"),
  );
});

test("unknown call target is rejected", () => {
  assert.throws(
    () => validateSegmentProgram([["call", "NoSuchProgram"]], "callerProg"),
    /NoSuchProgram/,
  );
});

test("fmt directive/argument mismatch is rejected both ways", () => {
  assert.throws(
    () => validateSegmentProgram([["fmt", "~a ~a", ["ref", "name"]]], "fmtProg"),
    /fmt/,
  );
  assert.throws(
    () => validateSegmentProgram(
      [["fmt", "~a", ["ref", "name"], ["ref", "name"]]], "fmtProg"),
    /fmt/,
  );
});

test("arg must be a non-negative integer literal", () => {
  assert.throws(() => validateSegmentProgram([["arg", -1]], "argProg"), /arg/);
  assert.throws(() => validateSegmentProgram([["arg", "zero"]], "argProg"), /arg/);
});
