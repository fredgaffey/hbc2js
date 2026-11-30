// try-tail writer: `try { S; T } catch { H }` -> `{ try { S } catch { H } T }`.
// The handler and every moved statement come out `===`-identical.
import type { Stmt } from "../../structure/ir.ts";
import type { Match, PassContext } from "../types.ts";
import { flatten } from "./match.ts";
import type { TryNode } from "./match.ts";

export function rewrite(m: Match<Stmt, number>, _ctx: PassContext): Stmt {
  const node = m.nodes[0]! as TryNode;
  const flat = flatten(node.body);
  const head = flat.slice(0, m.data);
  const body: Stmt = head.length === 1 ? head[0]! : { k: "seq", body: head };
  return { k: "seq", body: [{ ...node, body }, ...flat.slice(m.data)] };
}
