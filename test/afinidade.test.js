import { test } from "node:test";
import assert from "node:assert/strict";
import { escolherOriginal, notaDuracao, ordenar, segundos } from "../src/afinidade.js";

const r = (videoId, titulo, duracao) => ({ videoId, titulo, duracao, canal: "c" });

test("lê durações do YouTube", () => {
  assert.equal(segundos("4:58"), 298);
  assert.equal(segundos("1:02:03"), 3723);
  assert.equal(segundos(""), null);
});

test("escolhe como original o primeiro que não é karaokê, cover nem trecho curto", () => {
  const o = escolherOriginal([r("a", "Evidências (Karaokê)", "4:00"), r("b", "Evidências - Cover", "4:00"), r("c", "Evidências #shorts", "0:40"), r("d", "Chitãozinho & Xororó - Evidências (Clipe Oficial)", "4:40")]);
  assert.equal(o.videoId, "d");
  assert.equal(escolherOriginal([r("a", "karaoke", "4:00")]), null);
});

test("nota da duração: 1 quando bate e 0 longe demais", () => {
  assert.equal(notaDuracao(280, 280), 1);
  assert.ok(notaDuracao(260, 280) > 0.7);
  assert.equal(notaDuracao(140, 280), 0);
  assert.equal(notaDuracao(null, 280), null);
});

test("sem original, mantém karaokê primeiro e a ordem do YouTube", () => {
  const itens = [r("a", "Evidências ao vivo", "4:10"), r("b", "Evidências karaokê", "4:58"), r("c", "Evidências playback", "3:00")];
  assert.deepEqual(ordenar(itens, { dados: {} }).map((x) => x.videoId), ["b", "c", "a"]);
});

test("com o original, sobe o karaokê de duração parecida", () => {
  const itens = [r("curto", "Evidências karaokê (trecho)", "1:30"), r("certo", "Evidências karaokê", "4:35")];
  const ordem = ordenar(itens, { original: r("o", "Evidências clipe", "4:40"), dados: {} });
  assert.deepEqual(ordem.map((x) => x.videoId), ["certo", "curto"]);
});

test("a comparação de áudio vale mais e informa a diferença de tom", () => {
  const itens = [r("x", "Evidências karaokê", "4:40"), r("y", "Evidências karaokê", "4:40"), r("z", "Evidências karaokê novo", "4:40")];
  const dados = { evidencias: { original: "o", karaoke: { x: { semelhanca: 0.7, tom: 0 }, y: { semelhanca: 0.88, tom: -2 } } } };
  const ordem = ordenar(itens, { norm: "evidencias", original: r("o", "Evidências", "4:40"), dados });
  // y bate com o original (mesmo 2 semitons abaixo); z ainda não foi analisado; x foi e não bate
  assert.deepEqual(ordem.map((v) => v.videoId), ["y", "z", "x"]);
  assert.equal(ordem[0].tom, -2);
  assert.equal("tom" in ordem[1], false);
});

test("áudio: descarta só abaixo do piso e não descarta nada se nenhum karaokê bateu", () => {
  const itens = ["a", "b", "c", "d"].map((id) => r(id, `Música karaokê ${id}`, "4:00"));
  const original = r("o", "Música", "4:00");
  const ordem = (karaoke) => ordenar(itens, { norm: "musica", original, dados: { musica: { original: "o", karaoke } } }).map((x) => x.videoId);
  // a = karaokê feito do original sem voz (0,95); b = mesma música em outro tom (0,80, fica no
  // meio: não confirma por estar longe do melhor, mas não é descartada); c = outra música (0,70)
  assert.deepEqual(ordem({ a: { semelhanca: 0.95, tom: 0 }, b: { semelhanca: 0.8, tom: -2 }, c: { semelhanca: 0.7, tom: 0 } }), ["a", "b", "d", "c"]);
  // nenhum passou de 0,75: o original devia estar errado, então ninguém é descartado e vale a nota
  // combinada (a e c não vão para o fim da lista)
  assert.deepEqual(ordem({ c: { semelhanca: 0.6, tom: 0 }, a: { semelhanca: 0.55, tom: 0 } }), ["b", "a", "c", "d"]);
});
