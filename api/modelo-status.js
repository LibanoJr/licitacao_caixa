// Confere se o modelo 2.0.0 carrega na Vercel e se o hash é o declarado.
import { join } from "node:path";
import { carregarModelo, VERSAO, HASH_OFICIAL } from "./_lib/modelo.js";

let modelo = null;

export default function handler(req, res) {
  const inicio = Date.now();
  try {
    modelo = modelo || carregarModelo(join(process.cwd(), "modelo", "modelo_lgbm_v2.0.0.txt"));
    return res.status(200).json({ ok: true, versao: VERSAO, arvores: modelo.length, sha256: HASH_OFICIAL, carga_ms: Date.now() - inicio });
  } catch (err) {
    console.error("Falha ao carregar o modelo:", err.message);
    return res.status(500).json({ ok: false, erro: err.message });
  }
}
