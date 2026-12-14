// Copia public/ para pages/public/: o Cloudflare Pages só publica uma pasta que
// fique dentro da pasta do seu wrangler.toml (pages/). A cópia não vai para o git.
import { cpSync, rmSync } from "node:fs";

rmSync("pages/public", { recursive: true, force: true });
cpSync("public", "pages/public", { recursive: true });
