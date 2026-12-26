// Modelo 2.0.0 (LightGBM) em JavaScript puro.
// Destino no projeto: api/_lib/modelo.js
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

export const VERSAO = "2.0.0";
export const HASH_OFICIAL = "0c78fa07b6cd65e0bb353b8de200332d4d82db94f044e3f544b36a27586085aa";
export const VARIAVEIS = ["log_area", "idade", "padrao", "fracao", "terreno_unid", "andar", "meses",
  "x", "y", "xr1", "xr2", "quartos_est", "banheiros_est", "elevador_est", "vaga_decl", "vagas_est"];
const FATOR_PRIVATIVA = 0.63;

const lista = (s) => {
  const v = s.trim().split(/\s+/).map(Number);
  if (v.some(Number.isNaN)) throw new Error("Número inválido no arquivo do modelo.");
  return v;
};

export function carregarModelo(caminho) {
  const bytes = readFileSync(caminho);
  const hash = createHash("sha256").update(bytes).digest("hex");
  if (hash !== HASH_OFICIAL) throw new Error(`Modelo diferente do declarado: hash ${hash}`);
  const txt = bytes.toString("utf8");
  const nomes = /^feature_names=(.*)$/m.exec(txt)[1].trim().split(" ");
  if (nomes.join() !== VARIAVEIS.join()) throw new Error("Ordem das variáveis diferente do treino.");
  const corpo = txt.slice(txt.indexOf("\nTree=0"), txt.indexOf("\nend of trees"));
  return corpo.split(/\nTree=\d+\n/).slice(1).map((bloco) => {
    const c = {};
    for (const linha of bloco.split("\n")) {
      const i = linha.indexOf("=");
      if (i > 0) c[linha.slice(0, i)] = linha.slice(i + 1);
    }
    if (Number(c.num_cat) !== 0) throw new Error("Árvore com variável categórica não suportada.");
    const folhas = lista(c.leaf_value);
    if (folhas.length === 1) return { folhas };
    return { folhas, variavel: lista(c.split_feature), corte: lista(c.threshold),
      tipo: lista(c.decision_type), esq: lista(c.left_child), dir: lista(c.right_child) };
  });
}

function valorDaArvore(a, x) {
  if (a.folhas.length === 1) return a.folhas[0];
  let no = 0;
  while (no >= 0) {
    const tipo = a.tipo[no];
    const falta = (tipo >> 2) & 3; // 0 = nenhuma, 1 = zero, 2 = vazio
    let v = x[a.variavel[no]];
    if (Number.isNaN(v) && falta !== 2) v = 0;
    const usaPadrao = (falta === 1 && Math.abs(v) <= 1e-35) || (falta === 2 && Number.isNaN(v));
    const vaiEsquerda = usaPadrao ? (tipo & 2) !== 0 : v <= a.corte[no];
    no = vaiEsquerda ? a.esq[no] : a.dir[no];
  }
  return a.folhas[~no];
}

export function preverBruto(modelo, x) {
  let soma = 0;
  for (const a of modelo) soma += valorDaArvore(a, x);
  return soma;
}

const numero = (v) => (v === null || v === undefined || v === "" ? NaN : Number(v));

// im = uma linha da tabela iptu_apartamentos
export function montarVariaveis(im, anoAtual) {
  const area = numero(im.area_construida);
  const x = numero(im.x), y = numero(im.y);
  const p = area * FATOR_PRIVATIVA;
  const quartos = p < 40 ? 1 : p < 55 ? 2 : p < 70 ? 3 : p < 160 ? 4 : 5;
  const banheiros = p < 50 ? 1 : p < 55 ? 2 : p < 60 ? 1 : p < 70 ? 2 : p < 100 ? 3 : p < 140 ? 4 : 5;
  return [Math.log(area), Math.max(0, anoAtual - numero(im.ano_construcao)), numero(im.padrao),
    numero(im.fracao), numero(im.terreno_unid), numero(im.andar), 0, x, y, x + y, x - y,
    quartos, banheiros, numero(im.elevador_est), numero(im.vaga_decl), Math.max(0, quartos - 1)];
}

// O preço por m² multiplica a área construída do IPTU, nunca a privativa.
export function precificar(modelo, im, anoAtual) {
  const precoM2 = Math.exp(preverBruto(modelo, montarVariaveis(im, anoAtual)));
  return { precoM2, valor: precoM2 * numero(im.area_construida) };
}
