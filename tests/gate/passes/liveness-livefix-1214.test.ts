// Pre-landing fixes (review-livefix F2): a rebuilt function body (private-fields
// methods.ts rebuilds every method body, then queries liveness on it inside the
// driver) is a frame of its own and must not count as a stray query.
import { test } from "node:test";
import assert from "node:assert/strict";
import { regDeadAfter, stmtLists } from "../../../src/passes/ast.ts";
import { livenessStrayQueries, resetLivenessStrayQueries, setLivenessFrame, setLivenessStrict } from "../../../src/passes/liveness.ts";
import { jsToStmts } from "../../support/js-to-stmts.ts";

test("liveness strict: a rebuilt function body queried inside the driver is not stray", () => {
  const frameRoot = jsToStmts("r2 = 1; return r2;");
  const rebuilt = jsToStmts("r1 = 777; return 1;"); // fresh array, in no frame list
  resetLivenessStrayQueries();
  setLivenessStrict(true);
  const prev = setLivenessFrame(frameRoot);
  try {
    assert.equal(regDeadAfter(rebuilt, rebuilt, 0, "r1"), true);
    assert.equal(livenessStrayQueries(), 0);
  } finally {
    setLivenessFrame(prev);
    setLivenessStrict(false);
    resetLivenessStrayQueries();
  }
});

test("liveness strict: a same-frame sub-list passed as fnBody is still stray", () => {
  const frameRoot = jsToStmts("if (r2) { r1 = 777; } return r1;");
  const sub = stmtLists(frameRoot, { sameFrame: true }).find((l) => l !== frameRoot)!;
  resetLivenessStrayQueries();
  setLivenessStrict(true);
  const prev = setLivenessFrame(frameRoot);
  try {
    assert.throws(() => regDeadAfter(sub, sub, 0, "r1"));
  } finally {
    setLivenessFrame(prev);
    setLivenessStrict(false);
    resetLivenessStrayQueries();
  }
});
