// A failing {todo} test: node emits test:fail but exits 0, so the runner must stay green.
import { test } from "node:test";
test("todo failing", { todo: "not implemented yet" }, () => { throw new Error("todo fixture fails"); });
test("todo neighbour passes", () => {});
