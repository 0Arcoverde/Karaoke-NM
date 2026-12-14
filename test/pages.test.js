import assert from "node:assert/strict";
import { test } from "node:test";

import { onRequest } from "../pages/functions/api/[[path]].js";

test("Pages repassa /api/* ao Worker pelo service binding, sem mexer no pedido", async () => {
  const pedido = new Request("https://karaoke-nm.pages.dev/api/fila/adicionar", {
    method: "POST",
    body: JSON.stringify({ nome: "Ana" }),
  });
  let recebido;
  const env = {
    API: {
      fetch: async (req) => {
        recebido = req;
        return new Response('{"ok":true}', { status: 201 });
      },
    },
  };
  const res = await onRequest({ request: pedido, env });
  assert.equal(recebido, pedido);
  assert.equal(res.status, 201);
  assert.deepEqual(await res.json(), { ok: true });
});
