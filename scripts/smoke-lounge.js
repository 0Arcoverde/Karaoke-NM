// Teste rápido contra o YouTube de verdade, sem TV: cria um token para uma
// tela fictícia, abre a sessão e envia um setPlaylist. Serve para saber se o
// protocolo continua funcionando. Uso: npm run smoke:lounge
import { LoungeSession, refreshLoungeToken } from "../src/lounge.js";

const token = await refreshLoungeToken(`karaoke-smoke-${Date.now()}`);
console.log("1/3 token gerado");
const s = new LoungeSession({ loungeToken: token, deviceId: crypto.randomUUID() });
await s.connect();
console.log("2/3 sessão aberta", { sid: s.sid, eventos: s.lastEventId });
await s.setQueue(["dQw4w9WgXcQ"]);
console.log("3/3 setPlaylist aceito. Protocolo OK.");
