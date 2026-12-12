import test from "node:test";
import assert from "node:assert/strict";
import { createScreen } from "../apps/gateway/public/js/os/ansi.js";

test("terminal scrollback preserves unchanged rows and moves the cursor in one frame", (t) => {
  let frame, renders = 0;
  const nodes = [];
  const host = {
    insertBefore(node, next) { nodes.splice(next ? nodes.indexOf(next) : nodes.length, 0, node); },
  };
  globalThis.requestAnimationFrame = (callback) => { frame = callback; return 1; };
  globalThis.document = {
    createTextNode: (textContent) => ({ textContent }),
    createElement: () => ({
      childNodes: [],
      append(node) { this.childNodes.push(node); },
      replaceChildren() { this.childNodes = []; renders++; },
      remove() { nodes.splice(nodes.indexOf(this), 1); },
    }),
  };
  t.after(() => { delete globalThis.requestAnimationFrame; delete globalThis.document; });
  const screen = createScreen(host, { rows: 4 });
  const text = (node) => node.childNodes.map(n => n.textContent).join("");
  const cursors = () => nodes.filter(n => n.childNodes.some(c => c.className === "t-cursor"));
  screen.write(Array.from({ length: 3010 }, (_, i) => String(i)).join("\r\n"));
  frame();
  assert.equal(nodes.length, 3004);
  assert.equal(text(nodes[0]), "6");
  renders = 0;
  screen.write("\r\nnext");
  frame();
  assert.equal(renders, 2);
  assert.equal(text(nodes[0]), "7");
  assert.deepEqual(nodes.slice(-2).map(text), ["3009", "next "]);
  assert.deepEqual(cursors(), [nodes.at(-1)]);
  screen.write("\x1b[A");
  frame();
  assert.deepEqual(cursors(), [nodes.at(-2)]);
  // A burst can move edited lines into history before the next paint.
  screen.write("\rchanged" + "\r\nrow".repeat(8));
  frame();
  assert.equal(text(nodes.at(-9)), "changed");
  assert.deepEqual(cursors(), [nodes.at(-1)]);
  screen.write("\x1b[?1049hfull screen");
  frame();
  assert.equal(nodes.length, 4);
  assert.equal(text(nodes[0]), "full screen ");
  screen.write("\x1b[?1049l");
  frame();
  assert.equal(nodes.length, 3004);
  assert.equal(text(nodes.at(-9)), "changed");
  assert.deepEqual(cursors(), [nodes.at(-1)]);
  screen.clear();
  frame();
  assert.deepEqual(nodes.map(text), [" ", "", "", ""]);
});
