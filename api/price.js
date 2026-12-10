// api/price.js
// Endpoint de precificação — Edital CR 12/2026 CAIXA (GEHPA)
//
// Recebe DIRETO o JSON que o api/extract.js devolve, calcula um valor
// estimado e grava um registro de auditoria no banco (Neon Postgres).
// Desde a 1.1.2, se o banco falhar, NENHUM valor é emitido.
//
// ⚠️ LEIA ANTES DE USAR EM PRODUÇÃO:
// 1) obterPrecoM2() é a peça DESCARTÁVEL deste arquivo — tabela fixa hoje,
//    vira chamada a modelo treinado quando a base de dados de treino
//    chegar. O contrato (recebe dados extraídos, devolve preço) não muda.
// 2) Região é inferida do endereço por palavras-chave — best-effort, marca
//    revisão manual quando não reconhece.
// 3) "quartos"/"idade_imovel" não existem no schema do extract.js — só
//    entram no ajuste se vierem manualmente.

import { neon } from "@neondatabase/serverless";

// A integração Vercel Marketplace × Neon pode nomear a variável de formas
// diferentes dependendo do nome do recurso escolhido (ex: "STORAGE_" como
// prefixo). Tenta todas as variações plausíveis, na ordem de preferência
// (pooled primeiro, é o recomendado pra função serverless).
const CONNECTION_STRING =
  process.env.STORAGE_DATABASE_URL ||
  process.env.DATABASE_URL ||
  process.env.STORAGE_DATABASE_URL_UNPOOLED ||
  process.env.POSTGRES_URL ||
  process.env.POSTGRES_URL_NON_POOLING;

const sql = CONNECTION_STRING ? neon(CONNECTION_STRING) : null;

// ============================================================
// METADADOS DO MODELO — item 20.14 do Anexo I (controle de versão) e
// itens 2.2.iii / 17.6 (indicação de responsável pela modelagem e pela
// precificação em cada resultado entregue)
// ============================================================

// Atualizar VERSAO e DATA_ATUALIZACAO sempre que a metodologia mudar de
// verdade (troca de tabela de preço, mudança de fórmula de ajuste, ou —
// no futuro — troca da tabela fixa pelo modelo estatístico treinado).
// Isso é o que possibilita rastrear qual versão gerou qual precificação,
// exigência explícita do item 20.14 ("controle de versão e de vigência").
const METADADOS_MODELO = {
  versao: "1.1.4-baseline",
  tipo_modelo: "baseline_deterministico_referencia_regional",
  data_atualizacao: "2026-12-10",
  descricao: "Tabela de referência de preço/m² por região + ajustes percentuais fixos. Não é modelo estatístico treinado (ver Relatório do Modelo, Seção 3.1).",
  historico_versoes: [
    { versao: "1.0.0-baseline", data: "2026-08-24", mudanca: "Versão inicial: tabela DF + Cidade Ocidental/GO." },
    { versao: "1.1.0-baseline", data: "2026-10-02", mudanca: "São Paulo/SP (capital) com preço/m² por bairro; correção de leitura de área com separador de milhar; motivos de revisão explícitos." },
    { versao: "1.1.1-baseline", data: "2026-10-02", mudanca: "Definição explícita de cada tipo de área na extração; área construída para casas; área do terreno nunca usada como base." },
    { versao: "1.1.2-baseline", data: "2026-11-09", mudanca: "Registro de usuário, commit, ambiente, versão do Node e campos novos da extração em cada precificação; nenhuma precificação é emitida sem registro no banco." },
    { versao: "1.1.3-baseline", data: "2026-12-05", mudanca: "Cidade pelo final do endereço quando a comarca não é identificada (com revisão manual); revisão manual quando a estimativa diverge do valor de consolidação da matrícula. Fórmula de preço inalterada." },
    { versao: "1.1.4-baseline", data: "2026-12-10", mudanca: "Bairro de São Paulo não é mais identificado pelo nome da rua ou do prédio; idade da construção lida da averbação, com revisão manual quando ausente. Preços/m² e fatores de ajuste inalterados." },
  ],
};

// Responsáveis Técnicos — Roteiro do Relatório do Modelo (CAIXA, edital
// 012/2026), itens 1.2 (Modelo), 1.3 (Análise do Mercado Imobiliário) e
// 1.4 (Inserção de Dados e Emissão do Relatório). Aparecer em todo
// resultado é exigência dos itens 2.2.iii e 17.6 do Anexo I.
//
// Os valores padrão abaixo podem ser sobrescritos por variáveis de
// ambiente na Vercel (RT_<FUNCAO>_NOME / _REGISTRO / _FORMACAO /
// _TITULACAO / _VINCULO), sem mexer no código.
//
// CPF NÃO fica aqui de propósito: este objeto sai em toda resposta da API
// e em todo PDF — CPF só vai no Relatório do Modelo enviado à CAIXA (LGPD).
//
// Qualquer informação obrigatória que faltar vira uma "pendência" visível
// na tela e no PDF (nunca um null silencioso).
const RT_PADRAO = {
  modelagem: {
    nome: "Líbano Abboud Júnior",
    funcao: "RT pelo Modelo de Precificação Automatizada (item 1.2)",
    exige_registro: false,
  },
  analise_mercado_imobiliario: {
    nome: "Rogério César Soares Leite de Aleluia",
    funcao: "RT pela Análise do Mercado Imobiliário (item 1.3)",
    exige_registro: true, // CREA/CAU obrigatório no roteiro da CAIXA
  },
  emissao_relatorio: {
    nome: "Rogério César Soares Leite de Aleluia",
    funcao: "RT pela Inserção de Dados e Emissão do Relatório (item 1.4)",
    exige_registro: true, // CREA/CAU obrigatório no roteiro da CAIXA
  },
};

function rt(chave, prefixoEnv) {
  const padrao = RT_PADRAO[chave];
  const env = (campo) => (process.env[`${prefixoEnv}_${campo}`] || "").trim() || null;

  const nome = env("NOME") || padrao.nome || null;
  const registro = env("REGISTRO") || padrao.registro_profissional || null;

  const pendencias = [];
  if (!nome) pendencias.push(`nome (configurar ${prefixoEnv}_NOME)`);
  if (padrao.exige_registro && !registro) {
    pendencias.push(`registro CREA/CAU (configurar ${prefixoEnv}_REGISTRO)`);
  }

  return {
    nome: nome || "PENDENTE",
    funcao: padrao.funcao,
    registro_profissional: registro,
    formacao: env("FORMACAO"),
    titulacao: env("TITULACAO"),
    vinculo_empresa: env("VINCULO"),
    pendencias,
  };
}

const RESPONSAVEIS_TECNICOS = {
  modelagem: rt("modelagem", "RT_MODELAGEM"),
  analise_mercado_imobiliario: rt("analise_mercado_imobiliario", "RT_ANALISE"),
  emissao_relatorio: rt("emissao_relatorio", "RT_EMISSAO"),
};

// ============================================================
// MOTOR DE PRECIFICAÇÃO — parte que será substituída pelo modelo treinado
// ============================================================

const PRECO_M2_POR_CIDADE = {
  "brasilia-df": {
    valor_medio_fallback: 6000,
    regioes: {
      "setor sudoeste": { valor: 12000, fonte: "estimativa_terceiro" },
      "noroeste": { valor: 11500, fonte: "placeholder" },
      "lago sul": { valor: 12500, fonte: "estimativa_terceiro" },
      "lago norte": { valor: 8500, fonte: "placeholder" },
      "asa sul": { valor: 9114, fonte: "estimativa_terceiro" },
      "asa norte": { valor: 9000, fonte: "placeholder" },
      "aguas claras": { valor: 8545, fonte: "estimativa_terceiro" },
      "vicente pires": { valor: 6500, fonte: "placeholder" },
      "guara": { valor: 6253, fonte: "estimativa_terceiro" },
      "taguatinga": { valor: 5500, fonte: "placeholder" },
      "sobradinho": { valor: 4500, fonte: "placeholder" },
      "gama": { valor: 4200, fonte: "placeholder" },
      "samambaia": { valor: 4000, fonte: "placeholder" },
      "ceilandia": { valor: 3800, fonte: "placeholder" },
      "recanto das emas": { valor: 3800, fonte: "placeholder" },
      "planaltina": { valor: 3500, fonte: "placeholder" },
    },
  },
  // Entorno do DF, estado de Goiás — dado bem mais esparso que o DF, sem
  // agregado tipo FipeZAP disponível. Baseado em poucos anúncios
  // individuais (apartamento de entrada ~R$2.300/m², condomínios
  // fechados tipo Damha/Alphaville acima de R$4.000/m²).
  // Confiança BAIXA — validar assim que houver dado de venda real.
  "cidade-ocidental-go": {
    valor_medio_fallback: 3200,
    regioes: {
      "damha": { valor: 4200, fonte: "placeholder_baixa_confianca" },
      "alphaville": { valor: 4200, fonte: "placeholder_baixa_confianca" },
    },
  },
  // São Paulo/SP — CAPITAL (cidade designada pela CAIXA em 07/09/2026
  // para o Fluxo Pareado). Valores = mediana do preço PEDIDO por m² de
  // APARTAMENTOS à venda, por bairro, edição outubro/2026 de "A Corrida
  // dos Bairros" (acorridadosbairros.com.br/sp/sao-paulo/apartamentos/),
  // 45.870 anúncios. "n" = nº de anúncios do bairro; abaixo de 20 o
  // resultado vai pra revisão manual. São preços de OFERTA, não de
  // transação — não há fator de oferta aplicado nesta versão (ver
  // Relatório do Modelo). Atualizar mensalmente (a fonte atualiza dia 1).
  "sao-paulo-sp-capital": {
    valor_medio_fallback: 9475, // mediana da cidade, out/2026
    fonte_fallback: "mediana_cidade_anuncios_out2026",
    regioes: {
      "vila nova conceicao": { valor: 25397, n: 295, fonte: "mediana_anuncios_bairro" },
      "jardim europa": { valor: 22840, n: 60, fonte: "mediana_anuncios_bairro" },
      "jardim america": { valor: 20408, n: 169, fonte: "mediana_anuncios_bairro" },
      "jardim paulistano": { valor: 19780, n: 47, fonte: "mediana_anuncios_bairro" },
      "itaim bibi": { valor: 18919, n: 978, fonte: "mediana_anuncios_bairro" },
      "cerqueira cesar": { valor: 18558, n: 286, fonte: "mediana_anuncios_bairro" },
      "alto de pinheiros": { valor: 17715, n: 117, fonte: "mediana_anuncios_bairro" },
      "jardim das perdizes": { valor: 17610, n: 48, fonte: "mediana_anuncios_bairro" },
      "vila olimpia": { valor: 17143, n: 815, fonte: "mediana_anuncios_bairro" },
      "moema": { valor: 16552, n: 729, fonte: "mediana_anuncios_bairro" },
      "vila madalena": { valor: 16050, n: 412, fonte: "mediana_anuncios_bairro" },
      "pinheiros": { valor: 15916, n: 1002, fonte: "mediana_anuncios_bairro" },
      "jardim paulista": { valor: 15250, n: 744, fonte: "mediana_anuncios_bairro" },
      "brooklin": { valor: 14815, n: 1013, fonte: "mediana_anuncios_bairro" },
      "chacara klabin": { valor: 14408, n: 210, fonte: "mediana_anuncios_bairro" },
      "vila leopoldina": { valor: 14009, n: 77, fonte: "mediana_anuncios_bairro" },
      "alto da lapa": { valor: 13078, n: 110, fonte: "mediana_anuncios_bairro" },
      "vila clementino": { valor: 13081, n: 490, fonte: "mediana_anuncios_bairro" },
      "vila mariana": { valor: 12924, n: 1170, fonte: "mediana_anuncios_bairro" },
      "pompeia": { valor: 12868, n: 146, fonte: "mediana_anuncios_bairro" },
      "agua branca": { valor: 12750, n: 139, fonte: "mediana_anuncios_bairro" },
      "higienopolis": { valor: 12747, n: 458, fonte: "mediana_anuncios_bairro" },
      "campo belo": { valor: 12615, n: 1121, fonte: "mediana_anuncios_bairro" },
      "perdizes": { valor: 12391, n: 1094, fonte: "mediana_anuncios_bairro" },
      "barra funda": { valor: 11870, n: 171, fonte: "mediana_anuncios_bairro" },
      "consolacao": { valor: 11411, n: 886, fonte: "mediana_anuncios_bairro" },
      "santo amaro": { valor: 10893, n: 269, fonte: "mediana_anuncios_bairro" },
      "lapa": { valor: 10857, n: 89, fonte: "mediana_anuncios_bairro" },
      "analia franco": { valor: 10850, n: 1015, fonte: "mediana_anuncios_bairro" },
      "tatuape": { valor: 10741, n: 801, fonte: "mediana_anuncios_bairro" },
      "santa cecilia": { valor: 10525, n: 270, fonte: "mediana_anuncios_bairro" },
      "pacaembu": { valor: 10136, n: 40, fonte: "mediana_anuncios_bairro" },
      "ipiranga": { valor: 10105, n: 843, fonte: "mediana_anuncios_bairro" },
      "vila maria": { valor: 10080, n: 42, fonte: "mediana_anuncios_bairro" },
      "belenzinho": { valor: 10000, n: 121, fonte: "mediana_anuncios_bairro" },
      "saude": { valor: 9868, n: 320, fonte: "mediana_anuncios_bairro" },
      "butanta": { valor: 9576, n: 350, fonte: "mediana_anuncios_bairro" },
      "casa verde": { valor: 9561, n: 54, fonte: "mediana_anuncios_bairro" },
      "santana": { valor: 9536, n: 483, fonte: "mediana_anuncios_bairro" },
      "aclimacao": { valor: 9384, n: 944, fonte: "mediana_anuncios_bairro" },
      "mooca": { valor: 9355, n: 499, fonte: "mediana_anuncios_bairro" },
      "tucuruvi": { valor: 8805, n: 172, fonte: "mediana_anuncios_bairro" },
      "vila guilherme": { valor: 8774, n: 118, fonte: "mediana_anuncios_bairro" },
      "vila prudente": { valor: 8696, n: 245, fonte: "mediana_anuncios_bairro" },
      "vila sonia": { valor: 8589, n: 80, fonte: "mediana_anuncios_bairro" },
      "interlagos": { valor: 8571, n: 36, fonte: "mediana_anuncios_bairro" },
      "vila carrao": { valor: 8520, n: 268, fonte: "mediana_anuncios_bairro" },
      "jaguare": { valor: 8308, n: 153, fonte: "mediana_anuncios_bairro" },
      "vila formosa": { valor: 8258, n: 268, fonte: "mediana_anuncios_bairro" },
      "morumbi": { valor: 8182, n: 309, fonte: "mediana_anuncios_bairro" },
      "freguesia do o": { valor: 8000, n: 71, fonte: "mediana_anuncios_bairro" },
      "vila matilde": { valor: 7763, n: 91, fonte: "mediana_anuncios_bairro" },
      "cambuci": { valor: 7741, n: 268, fonte: "mediana_anuncios_bairro" },
      "vila andrade": { valor: 7579, n: 358, fonte: "mediana_anuncios_bairro" },
      "sapopemba": { valor: 7499, n: 12, fonte: "mediana_anuncios_bairro" },
      "jabaquara": { valor: 7421, n: 148, fonte: "mediana_anuncios_bairro" },
      "cidade ademar": { valor: 7419, n: 21, fonte: "mediana_anuncios_bairro" },
      "mandaqui": { valor: 7271, n: 124, fonte: "mediana_anuncios_bairro" },
      "itaquera": { valor: 5958, n: 104, fonte: "mediana_anuncios_bairro" },
    },
  },
  // Próximas cidades entram aqui como novas chaves.
};

// Padrões de identificação de CIDADE (a partir de comarca_uf). Cada
// cidade nova (escolhida pelo time ou atribuída pela CAIXA) só precisa
// de uma entrada aqui + uma entrada em PRECO_M2_POR_CIDADE.
// Extrai a UF (estado) do texto do comarca_uf, quando disponível — usado
// pra desambiguar nomes de cidade que existem em mais de um estado (ex:
// "Planaltina" existe no DF e em Goiás, como cidades diferentes).
function extrairUF(comarcaUf) {
  const texto = normalizar(comarcaUf);
  if (/\bdf\b/.test(texto) || texto.includes("distrito federal")) return "df";
  if (/\bgo\b/.test(texto) || texto.includes("goias") || texto.includes("goiania")) return "go";
  if (/\bsp\b/.test(texto) || texto.includes("sao paulo")) return "sp";
  if (/\brj\b/.test(texto) || texto.includes("rio de janeiro")) return "rj";
  if (/\bmg\b/.test(texto) || texto.includes("minas gerais")) return "mg";
  return null;
}

// Detecta QUALQUER UF do Brasil — usado só pra escolher o motivo certo de
// recusa quando a cidade não está na tabela. Separado de extrairUF() de
// propósito: aquela resolve colisões de nome e não pode mudar de
// comportamento. Aqui, a sigla só vale no FIM do texto ("Curitiba/PR",
// "Foro Central - PR"), porque siglas como SE, AL, PA e ES também são
// palavras comuns. Nomes de estado valem em qualquer posição (exceto
// "Pará", que é a preposição "para" sem acento).
const SIGLAS_UF = ["ac","al","ap","am","ba","ce","df","es","go","ma","mt","ms","mg","pa","pb","pr","pe","pi","rj","rn","rs","ro","rr","sc","sp","se","to"];
const NOMES_UF = [
  ["mato grosso do sul", "ms"], ["mato grosso", "mt"], ["rio grande do norte", "rn"],
  ["rio grande do sul", "rs"], ["rio de janeiro", "rj"], ["espirito santo", "es"],
  ["santa catarina", "sc"], ["distrito federal", "df"], ["minas gerais", "mg"],
  ["sao paulo", "sp"], ["parana", "pr"], ["paraiba", "pb"], ["pernambuco", "pe"],
  ["alagoas", "al"], ["sergipe", "se"], ["bahia", "ba"], ["ceara", "ce"], ["piaui", "pi"],
  ["maranhao", "ma"], ["tocantins", "to"], ["amazonas", "am"], ["amapa", "ap"],
  ["roraima", "rr"], ["rondonia", "ro"], ["goias", "go"], ["acre", "ac"],
];

function detectarQualquerUF(comarcaUf) {
  const texto = normalizar(comarcaUf);
  if (!texto) return null;
  const fim = texto.match(/(?:^|[\s\/\-(,.])([a-z]{2})\)?\s*$/);
  if (fim && SIGLAS_UF.includes(fim[1])) return fim[1];
  for (const [nome, uf] of NOMES_UF) {
    if (new RegExp(`\\b${nome}\\b`).test(texto)) return uf;
  }
  return null;
}

// Cada entrada pode exigir uma UF específica (campo "uf") — usado só
// onde existe colisão de nome real. Entradas sem "uf" casam só pelo nome.
// ORDEM IMPORTA: entradas com "uf" que resolvem colisão devem vir ANTES
// do padrão genérico que colide (ex: "planaltina" do DF).
const PADROES_CIDADE = [
  // Colisão conhecida: Planaltina existe como cidade separada em GO E
  // como Região Administrativa do DF. Sem confirmar a UF, não adivinha.
  { padroes: ["planaltina"], uf: "go", cidade: "planaltina-go" },

  { padroes: ["cidade ocidental"], cidade: "cidade-ocidental-go" },
  { padroes: ["luziania"], cidade: "luziania-go" },
  { padroes: ["valparaiso"], cidade: "valparaiso-go" },
  { padroes: ["novo gama"], cidade: "novo-gama-go" },
  { padroes: ["aguas lindas"], cidade: "aguas-lindas-go" },
  { padroes: ["formosa"], cidade: "formosa-go" },
  { padroes: ["anapolis"], cidade: "anapolis-go" },
  { padroes: ["caldas novas"], cidade: "caldas-novas-go" },
  { padroes: ["rio verde"], cidade: "rio-verde-go" },
  { padroes: ["goiatuba"], cidade: "goiatuba-go" },
  { padroes: ["goiania"], cidade: "rm-goiania-go" },

  // SP tem 3 regiões distintas na lista — nomes mais específicos primeiro,
  // "sao paulo" genérico por último (senão captura os outros dois).
  { padroes: ["campinas"], cidade: "rm-campinas-sp" },
  { padroes: ["vale do paraiba", "sao jose dos campos", "taubate"], cidade: "rm-vale-paraiba-sp" },
  // Designada pela CAIXA em 07/09/2026 como primeira cidade real de
  // Fluxo Pareado — especificamente a CIDADE de São Paulo/SP, não a
  // Região Metropolitana inteira (por isso o nome não usa prefixo "rm-",
  // diferente de Campinas/Rio/BH/Vale do Paraíba abaixo).
  { padroes: ["sao paulo"], cidade: "sao-paulo-sp-capital" },

  { padroes: ["rio de janeiro"], cidade: "rm-rio-de-janeiro-rj" },
  { padroes: ["belo horizonte"], cidade: "rm-belo-horizonte-mg" },

  // DF — inclui nomes de circunscrições/RAs conhecidas (nem toda matrícula
  // do DF tem "Brasília" ou "Distrito Federal" literal no comarca_uf; o DF
  // tem múltiplas circunscrições judiciárias). Fica por último porque
  // "planaltina" aqui só deve casar quando a entrada específica de GO
  // acima já foi descartada (UF não era go).
  {
    padroes: [
      "brasilia", "distrito federal", "taguatinga", "ceilandia", "sobradinho",
      "gama", "nucleo bandeirante", "santa maria", "brazlandia", "planaltina",
    ],
    cidade: "brasilia-df",
  },
];

// Padrões de identificação de REGIÃO dentro de cada cidade — cada cidade
// tem sua própria lista, porque a convenção de endereço muda de lugar
// pra lugar (DF usa código de quadra, outras cidades podem usar nome de
// bairro/condomínio direto).
const PADROES_REGIAO_POR_CIDADE = {
  "brasilia-df": [
    { padroes: ["sqsw", "clsw", "crsw", "sudoeste"], regiao: "setor sudoeste" },
    { padroes: ["sqnw", "clnw", "noroeste"], regiao: "noroeste" },
    { padroes: ["shis", "lago sul"], regiao: "lago sul" },
    { padroes: ["shin", "lago norte"], regiao: "lago norte" },
    { padroes: ["sqs", "asa sul"], regiao: "asa sul" },
    { padroes: ["sqn", "asa norte"], regiao: "asa norte" },
    { padroes: ["aguas claras"], regiao: "aguas claras" },
    { padroes: ["vicente pires"], regiao: "vicente pires" },
    { padroes: ["taguatinga"], regiao: "taguatinga" },
    { padroes: ["ceilandia"], regiao: "ceilandia" },
    { padroes: ["samambaia"], regiao: "samambaia" },
    { padroes: ["guara"], regiao: "guara" },
    { padroes: ["recanto das emas"], regiao: "recanto das emas" },
    { padroes: ["gama"], regiao: "gama" },
    { padroes: ["sobradinho"], regiao: "sobradinho" },
    { padroes: ["planaltina"], regiao: "planaltina" },
  ],
  "cidade-ocidental-go": [
    { padroes: ["damha"], regiao: "damha" },
    { padroes: ["alphaville"], regiao: "alphaville" },
  ],
  // São Paulo: bairro por nome. ORDEM IMPORTA — nomes mais específicos
  // antes dos genéricos que os contêm (ex: "vila mariana" antes de
  // "vila maria"; "alto de pinheiros" antes de "pinheiros"). Bairros com
  // nome genérico demais pra casar com segurança no endereço (Centro,
  // Liberdade, Paraíso, Bela Vista, Brás, República, Luz, Penha) ficam de
  // fora de propósito e caem no valor da cidade + revisão manual.
  "sao-paulo-sp-capital": [
    { padroes: ["vila nova conceicao"], regiao: "vila nova conceicao" },
    { padroes: ["jardim europa"], regiao: "jardim europa" },
    { padroes: ["jardim paulistano"], regiao: "jardim paulistano" },
    { padroes: ["jardim paulista"], regiao: "jardim paulista" },
    { padroes: ["jardim america da penha"], regiao: null }, // homônimo barato — não confundir com Jd. América
    { padroes: ["jardim america"], regiao: "jardim america" },
    { padroes: ["itaim bibi"], regiao: "itaim bibi" },
    { padroes: ["cerqueira cesar"], regiao: "cerqueira cesar" },
    { padroes: ["alto de pinheiros", "alto pinheiros"], regiao: "alto de pinheiros" },
    { padroes: ["jardim das perdizes"], regiao: "jardim das perdizes" },
    { padroes: ["vila olimpia"], regiao: "vila olimpia" },
    { padroes: ["moema"], regiao: "moema" },
    { padroes: ["vila madalena"], regiao: "vila madalena" },
    { padroes: ["pinheiros"], regiao: "pinheiros" },
    { padroes: ["brooklin"], regiao: "brooklin" },
    { padroes: ["chacara klabin"], regiao: "chacara klabin" },
    { padroes: ["vila leopoldina"], regiao: "vila leopoldina" },
    { padroes: ["alto da lapa"], regiao: "alto da lapa" },
    { padroes: ["lapa de baixo"], regiao: null },
    { padroes: ["vila clementino"], regiao: "vila clementino" },
    { padroes: ["vila mariana"], regiao: "vila mariana" },
    { padroes: ["pompeia"], regiao: "pompeia" },
    { padroes: ["agua branca"], regiao: "agua branca" },
    { padroes: ["higienopolis"], regiao: "higienopolis" },
    { padroes: ["campo belo"], regiao: "campo belo" },
    { padroes: ["perdizes"], regiao: "perdizes" },
    { padroes: ["barra funda"], regiao: "barra funda" },
    { padroes: ["consolacao"], regiao: "consolacao" },
    { padroes: ["santo amaro"], regiao: "santo amaro" },
    { padroes: ["lapa"], regiao: "lapa" },
    { padroes: ["analia franco"], regiao: "analia franco" },
    { padroes: ["tatuape"], regiao: "tatuape" },
    { padroes: ["santa cecilia"], regiao: "santa cecilia" },
    { padroes: ["pacaembu"], regiao: "pacaembu" },
    { padroes: ["ipiranga"], regiao: "ipiranga" },
    { padroes: ["vila maria alta"], regiao: null },
    { padroes: ["vila maria"], regiao: "vila maria" },
    { padroes: ["belenzinho"], regiao: "belenzinho" },
    { padroes: ["saude"], regiao: "saude" },
    { padroes: ["vila butanta"], regiao: null },
    { padroes: ["butanta"], regiao: "butanta" },
    { padroes: ["casa verde"], regiao: "casa verde" },
    { padroes: ["alto de santana", "chacara santana"], regiao: null },
    { padroes: ["santana"], regiao: "santana" },
    { padroes: ["aclimacao"], regiao: "aclimacao" },
    { padroes: ["mooca"], regiao: "mooca" },
    { padroes: ["tucuruvi"], regiao: "tucuruvi" },
    { padroes: ["vila guilherme"], regiao: "vila guilherme" },
    { padroes: ["parque da vila prudente"], regiao: null },
    { padroes: ["vila prudente"], regiao: "vila prudente" },
    { padroes: ["vila sonia"], regiao: "vila sonia" },
    { padroes: ["interlagos"], regiao: "interlagos" },
    { padroes: ["vila carrao"], regiao: "vila carrao" },
    { padroes: ["jaguare"], regiao: "jaguare" },
    { padroes: ["vila formosa"], regiao: "vila formosa" },
    { padroes: ["paraiso do morumbi", "fonte do morumbi", "parque do morumbi", "portal do morumbi"], regiao: null },
    { padroes: ["morumbi"], regiao: "morumbi" },
    { padroes: ["freguesia do o"], regiao: "freguesia do o" },
    { padroes: ["vila matilde"], regiao: "vila matilde" },
    { padroes: ["cambuci"], regiao: "cambuci" },
    { padroes: ["vila andrade"], regiao: "vila andrade" },
    { padroes: ["sapopemba"], regiao: "sapopemba" },
    { padroes: ["jabaquara"], regiao: "jabaquara" },
    { padroes: ["cidade ademar"], regiao: "cidade ademar" },
    { padroes: ["mandaqui"], regiao: "mandaqui" },
    { padroes: ["itaquera"], regiao: "itaquera" },
  ],
  // As demais cidades novas ainda não têm sub-região mapeada — caem no
  // valor médio da cidade (quando configurado) até haver dado de bairro.
};

// Preço de último recurso quando a cidade nem consta em
// PRECO_M2_POR_CIDADE ainda (ex: CAIXA atribuiu uma cidade nova que o
// time ainda não configurou, ou uma das 16 cidades novas que já são
// RECONHECIDAS mas ainda não têm preço validado — ver nota abaixo).
// Propositalmente conservador — sempre marca revisão manual, nunca deve
// ser usado pra fechar um valor "de verdade".
const VALOR_M2_CIDADE_NAO_CONFIGURADA = 5000;

function identificarCidade(comarcaUf) {
  const texto = normalizar(comarcaUf);
  const ufDetectada = extrairUF(comarcaUf);

  for (const { padroes, uf: ufExigida, cidade } of PADROES_CIDADE) {
    const bateNome = padroes.some((p) => texto.includes(p));
    if (!bateNome) continue;
    if (ufExigida && ufDetectada !== ufExigida) continue; // nome bate, mas UF não confirma — evita colisão
    return cidade;
  }

  // Nenhum nome casou, mas a UF foi detectada com segurança:
  // - DF só tem uma "cidade" no modelo (Brasília e RAs), então "Registro
  //   de Imóveis do DF" sem nome de cidade já basta.
  // - Em SP, os cartórios da capital se identificam como "da Capital"
  //   (ex: "14º Oficial de Registro de Imóveis da Capital - SP").
  if (ufDetectada === "df") return "brasilia-df";
  if (ufDetectada === "sp" && /\bcapital\b/.test(texto)) return "sao-paulo-sp-capital";

  return null; // cidade não reconhecida — não inventar, sinalizar
}

// (1.1.4) Trechos do endereço que nunca são bairro: rua, prédio e unidade.
// Sem isso, "Avenida Ipiranga, ..., República" virava bairro Ipiranga.
const NAO_E_BAIRRO = /^(rua|r\.?|avenida|av\.?|alameda|al\.?|praca|travessa|largo|estrada|rodovia|viaduto|ladeira|edificio|ed\.?|condominio|conjunto|empreendimento|residencial|torre|bloco|apartamento|apto\.?)\s/;

function identificarRegiao(enderecoCompleto, cidade) {
  const lista = PADROES_REGIAO_POR_CIDADE[cidade];
  if (!lista) return null;
  // regiao: null = homônimo conhecido, de propósito sem preço próprio —
  // para a busca aqui (não deixa cair no padrão genérico errado).
  const buscar = (t) => lista.find(({ padroes }) => padroes.some((p) => t.includes(p)));
  const texto = normalizar(enderecoCompleto);
  if (cidade !== "sao-paulo-sp-capital") return buscar(texto)?.regiao ?? null;

  // São Paulo: do fim para o começo, ignorando rua, prédio e unidade
  const trechos = texto.split(/,|\s[-–]\s/).map((t) => t.trim())
    .filter((t) => t && !NAO_E_BAIRRO.test(t)).reverse();
  for (const t of trechos) {
    const achou = buscar(t);
    if (achou) return achou.regiao;
  }
  return null;
}

// (1.1.3) Cidade pelo FIM do endereço ("..., Saúde, São Paulo/SP"). Só o
// último trecho, e só se vier com UF, porque logradouros como "Rua São
// Paulo" ou "Av. Brasília" existem em outras cidades. Usado apenas quando
// a comarca não identificou a cidade, e sempre manda pra revisão manual.
function cidadeDoEndereco(enderecoCompleto) {
  const partes = String(enderecoCompleto || "").split(",").map((p) => p.trim()).filter(Boolean);
  const ultimo = partes[partes.length - 1] || "";
  if (!/[\/\-]\s*[A-Za-z]{2}\s*$/.test(ultimo)) return null; // exige "Cidade/UF" ou "Cidade - UF"
  return identificarCidade(ultimo);
}

// (1.1.3) Valor em reais vindo da extração ("R$220.205,00", "220.205", "220205.00").
function parseValorBR(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "number") return Number.isFinite(v) && v > 0 ? v : null;
  const t = String(v).replace(/[^\d,.]/g, "");
  if (!t) return null;
  let n;
  if (t.includes(",")) n = Number(t.replace(/\./g, "").replace(",", "."));
  else if (/^\d+\.\d{2}$/.test(t)) n = Number(t);
  else n = Number(t.replace(/\./g, ""));
  return Number.isFinite(n) && n > 0 ? n : null;
}

// (1.1.3) Desvio máximo aceito entre a estimativa e o valor de
// consolidação registrado na matrícula antes de mandar pra revisão
// manual. Ajustável na Vercel (ex: 0.4 = 40%), sem mexer no código.
const LIMITE_DIVERGENCIA_CONSOLIDACAO = Number(process.env.LIMITE_DIVERGENCIA_CONSOLIDACAO) || 0.4;

function valorConsolidacao(dados) {
  const lista = Array.isArray(dados.valores_mencionados) ? dados.valores_mencionados : [];
  const valores = lista
    .filter((v) => normalizar(v && v.tipo).includes("consolid"))
    .map((v) => parseValorBR(v.valor))
    .filter((n) => n !== null);
  return valores.length ? valores[valores.length - 1] : null; // o mais recente
}

function obterPrecoM2(dadosExtraidos) {
  let cidade = identificarCidade(dadosExtraidos.comarca_uf);
  let origemCidade = cidade ? "comarca" : null;
  if (!cidade) {
    cidade = cidadeDoEndereco(dadosExtraidos.endereco_completo);
    if (cidade) origemCidade = "endereco";
  }

  if (!cidade || !PRECO_M2_POR_CIDADE[cidade]) {
    // Cidade não configurada ainda — não travamos o cálculo, mas
    // deixamos bem explícito que é um chute de última instância.
    return {
      precoM2: VALOR_M2_CIDADE_NAO_CONFIGURADA,
      fonte: "cidade_nao_configurada",
      regiao: null,
      cidade: cidade || "nao_identificada",
      origemCidade,
    };
  }

  const tabelaCidade = PRECO_M2_POR_CIDADE[cidade];
  const regiao = identificarRegiao(dadosExtraidos.endereco_completo, cidade);
  const infoRegiao = regiao ? tabelaCidade.regioes[regiao] : null;

  return {
    precoM2: infoRegiao ? infoRegiao.valor : tabelaCidade.valor_medio_fallback,
    fonte: infoRegiao ? infoRegiao.fonte : (tabelaCidade.fonte_fallback || "fallback_medio_cidade"),
    amostraN: infoRegiao && Number.isFinite(infoRegiao.n) ? infoRegiao.n : null,
    regiao: infoRegiao ? regiao : null,
    cidade,
    origemCidade,
  };
}

// Fontes de preço consideradas "de referência" (não placeholder). Fora
// desta lista, a precificação sai mas vai pra revisão manual.
const FONTES_DE_REFERENCIA = new Set(["estimativa_terceiro", "mediana_anuncios_bairro"]);
const AMOSTRA_MINIMA_CONFIAVEL = 20;

// ============================================================
// CAMADA ESTÁVEL — parsing, validação, resposta, auditoria
// ============================================================

function normalizar(texto) {
  if (!texto) return "";
  return texto
    .toString()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim();
}

// Lê área vinda da extração. Formatos esperados:
//   brasileiro: "1.234,56" / "65,32" (vírgula decimal, ponto milhar)
//   internacional: "65.32" / 65.32 (número JSON)
// O caso perigoso é "1.200" (um ponto, exatamente 3 dígitos depois): em
// matrícula brasileira isso é MIL E DUZENTOS, mas um "65.320" pode ser o
// LLM convertendo "65,320" pra ponto decimal. Antes, "1.200" virava
// 1,2 m² sem nenhum aviso (bug real: imóvel de 1.200 m² precificado a
// R$ 15 mil e marcado "OK"). Agora resolve pela plausibilidade e, se a
// leitura foi ambígua, devolve ambigua=true pra forçar revisão manual.
const AREA_MIN_PLAUSIVEL = 15;      // m² — abaixo disso, só box/vaga
const AREA_MAX_PLAUSIVEL = 50000;   // m² — gleba grande; acima é erro

function interpretarArea(valor) {
  if (valor === null || valor === undefined || valor === "") return { valor: null, ambigua: false };
  if (typeof valor === "number") {
    return { valor: Number.isFinite(valor) && valor > 0 ? valor : null, ambigua: false };
  }
  let texto = valor.toString().replace(/m²|m2|metros quadrados/gi, "").replace(/\s/g, "").trim();
  if (!texto) return { valor: null, ambigua: false };

  const temVirgula = texto.includes(",");
  const qtdPontos = (texto.match(/\./g) || []).length;
  const plausivel = (n) => n >= AREA_MIN_PLAUSIVEL && n <= AREA_MAX_PLAUSIVEL;

  if (temVirgula) {
    texto = texto.replace(/\./g, "").replace(",", ".");
  } else if (qtdPontos > 1) {
    texto = texto.replace(/\./g, "");
  } else if (qtdPontos === 1 && /^\d{1,3}\.\d{3}$/.test(texto)) {
    // "1.200" ou "65.320": duas leituras possíveis
    const comoDecimal = parseFloat(texto);
    const comoMilhar = parseFloat(texto.replace(".", ""));
