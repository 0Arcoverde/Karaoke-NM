// Login do admin. A senha vem do segredo ADMIN_PASSWORD do Worker (que o
// deploy copia do segredo de mesmo nome no GitHub). O login devolve um token
// assinado com HMAC que vale 12 horas; nada fica guardado no servidor.

const VALIDADE_MS = 12 * 60 * 60 * 1000;
const enc = new TextEncoder();

async function hmac(segredo, msg) {
  const key = await crypto.subtle.importKey("raw", enc.encode(segredo), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function iguais(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

export async function senhaConfere(senha, segredo) {
  if (!segredo || typeof senha !== "string") return false;
  // Compara os hashes, para o tempo não depender do tamanho da senha.
  return iguais(await hmac("senha", senha), await hmac("senha", segredo));
}

export async function criarToken(segredo, agora = Date.now()) {
  const exp = agora + VALIDADE_MS;
  return `${exp}.${await hmac(segredo, `admin.${exp}`)}`;
}

export async function tokenValido(token, segredo, agora = Date.now()) {
  if (!segredo || typeof token !== "string") return false;
  const [exp, sig] = token.split(".");
  if (!exp || !sig || Number(exp) < agora) return false;
  return iguais(sig, await hmac(segredo, `admin.${exp}`));
}
