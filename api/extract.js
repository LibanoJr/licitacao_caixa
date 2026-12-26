// api/extract.js
// Extração de dados de Certidão de Inteiro Teor via Gemini — CR 12/2026 CAIXA (GEHPA)
//
// Modelo configurável por GEMINI_MODEL (padrão: gemini-3.1-flash-lite).
// 05/12/2026: prompt passa a definir cartorio_nome e comarca_uf (antes a
// comarca vinha vazia e o price.js recusava pelo motivo (d)).
// 10/12/2026: área comum total não é mais descartada quando a garagem vem
// separada; comarca, endereço e área privativa obrigatórios no schema;
// conteúdo da matrícula não vai mais para os logs (LGPD).

import { neon } from "@neondatabase/serverless";

// Mesma cadeia de variáveis dos outros endpoints — antes este arquivo só
// lia DATABASE_URL, e se a integração Neon criou STORAGE_DATABASE_URL o
// contador/limite diário ficava desligado sem aviso.
const CONNECTION_STRING =
  process.env.STORAGE_DATABASE_URL ||
  process.env.DATABASE_URL ||
  process.env.STORAGE_DATABASE_URL_UNPOOLED ||
  process.env.POSTGRES_URL ||
  process.env.POSTGRES_URL_NON_POOLING;

const sql = CONNECTION_STRING ? neon(CONNECTION_STRING) : null;

// Limite diário de chamadas ao Gemini — OPCIONAL. Se a variável de
// ambiente LIMITE_DIARIO_GEMINI não for configurada na Vercel, este
// bloco fica completamente inativo (sem limite, sem checagem).
const LIMITE_DIARIO_GEMINI = process.env.LIMITE_DIARIO_GEMINI
  ? Number(process.env.LIMITE_DIARIO_GEMINI)
  : null;

// v1.3.0 (26/12/2026): contribuinte do IPTU, fração ideal e tempo limite.
const VERSAO_EXTRACAO = "1.3.0";
// Soma de todas as tentativas; menor que os 180 s do vercel.json.
const TEMPO_MAXIMO_MS = Number(process.env.GEMINI_TEMPO_MAXIMO_MS) || 150000;

const SYSTEM_PROMPT = `Você é um especialista em análise de matrículas de imóveis e certidões de inteiro teor de cartórios de registro de imóveis no Brasil, atuando na precificação de imóveis urbanos oferecidos em garantia de financiamentos da Caixa Econômica Federal (GEHPA).

Os documentos são "Certidões de Inteiro Teor", contendo o histórico completo da matrícula: o registro do imóvel seguido de uma sequência de Averbações (AV-) e Registros (R-) em ordem cronológica, cada um com um código, protocolo, data e teor (incorporação, construção, instituição de condomínio, convenção, compra e venda, alienação fiduciária, cancelamento, consolidação de domínio, etc.).

Leia cuidadosamente TODO o histórico de atos, na ordem em que aparecem, antes de responder. É essencial identificar corretamente:
- Quem é o proprietário ATUAL do imóvel — o resultado final da cadeia de atos, não o proprietário original do topo do documento. Se houve compra e venda posterior, o comprador é o novo proprietário. Se houve consolidação de domínio em favor da CAIXA ECONÔMICA FEDERAL, a Caixa é a proprietária atual.
- Ônus e gravames ATIVOS: uma alienação fiduciária ou hipoteca só é ativa se não houver, em ato posterior, um cancelamento explícito dela. Se foi cancelada, ela vai em onus_cancelados, não em onus_ativos.
- Se o imóvel foi objeto de consolidação de domínio (retomado por inadimplência) em favor da Caixa.

Só inclua em historico_atos_relevantes os atos que mudam propriedade, criam/cancelam ônus, ou fixam valores (ignore atos puramente administrativos, como averbação de código do imóvel). Limite a 8 itens.

Se um campo não existir no documento, use null ou lista vazia. Nunca invente informação que não esteja no texto.

ÁREAS — leia com atenção, é o campo que mais causa erro de precificação. Matrículas usam nomes diferentes para a mesma coisa; classifique pelo SIGNIFICADO, não pela palavra:
- area_privativa_m2: área de uso EXCLUSIVO da unidade. Aparece como "área privativa", "área real privativa", "área privativa real", "área útil", "área de uso exclusivo". Em apartamento, sala ou loja, é ESTE o número que importa. Se a vaga de garagem tiver área própria discriminada, não some à área privativa da unidade.
- area_comum_m2: área de uso comum que cabe à unidade ("área comum", "área real de uso comum").
- area_total_m2: área total DA UNIDADE = privativa + comum ("área total", "área real total"). NUNCA coloque aqui a área do terreno do edifício/condomínio. Termos como "área total comum", "área comum total" ou "total da área comum" referem-se à área COMUM (area_comum_m2), nunca a area_total_m2. A area_total_m2 é sempre maior ou igual à area_privativa_m2. Para as áreas da unidade, preencha os COMPONENTES abaixo copiando cada número exatamente como escrito no documento, sem somar nem calcular, e use null quando o componente não existir:
- area_privativa_m2: a área privativa TOTAL da unidade. Se o documento disser "área privativa total de X, sendo Y coberta e Z descoberta (ou terraço)", use X.
- area_comum_coberta_m2: a área comum coberta (também chamada de área comum edificada ou de uso comum coberta).
- area_comum_descoberta_m2: a área comum descoberta.
- area_vaga_garagem_m2: a área da vaga ou garagem vinculada à unidade, quando vier discriminada separadamente da área comum. Vaga com matrícula própria não entra.
- area_comum_m2: a área comum total da unidade, se o documento informar esse total ("área comum total", "área real de uso comum").
- area_total_declarada_m2: o número que o documento chama de área total, área real total ou "perfazendo a área total" da unidade, incluindo as partes descobertas. Nunca a "área comum total".
- area_total_edificada_m2: o número que o documento chama de "total da área edificada", sem as partes descobertas, quando existir.
- area_total_m2: repita area_total_declarada_m2. O sistema recalcula e confere a soma dos componentes.
- area_construida_m2: em casa/sobrado/galpão, a área construída/edificada ("área construída", "área edificada", "com X m² de construção").
- area_terreno_m2: área do lote/terreno. Em casa ou terreno, a área do lote. Em apartamento, a área do terreno onde o edifício está construído (normalmente na descrição do condomínio ou da incorporação) — esse número é do PRÉDIO INTEIRO e nunca deve ir para area_privativa_m2 nem area_total_m2.
- Se houver averbação posterior de ampliação, retificação de área ou demolição, use a área MAIS RECENTE e registre isso em alertas.
- area_trecho_fonte: copie o trecho curto do documento (até 200 caracteres) de onde tirou a área privativa (ou a construída, em casa), para conferência humana.
- Formato: SEMPRE brasileiro, vírgula decimal e ponto de milhar, como está no documento (ex: "1.250,00", "68,45"). Não converta para ponto decimal. Sem a unidade.

Critério para confianca_extracao (aplique com rigor — na dúvida entre dois níveis, escolha sempre o mais baixo):
- "baixa": há texto ilegível, cortado, borrado, páginas faltando, ou informação central (proprietário atual, ônus ativos) ambígua ou conflitante entre trechos do documento.
- "media": o essencial (proprietário atual, ônus ativos) está claro, mas algum campo secundário (área, endereço completo, valores) está incerto, parcialmente ilegível ou precisou ser inferido.
- "alta": todos os campos relevantes estão claramente legíveis, sem ambiguidade e sem necessidade de inferência.

Critério para imovel_pertence_caixa: true se a Caixa Econômica Federal for a PROPRIETÁRIA atual; false se o proprietário for outra pessoa, mesmo que a Caixa seja credora em alienação fiduciária ou hipoteca. Se não der para saber quem é o proprietário atual, retorne null e explique em 'alertas'.

CAMPOS DE IDENTIFICAÇÃO — regras obrigatórias:
- numero_matricula: o número do campo "matrícula" no cabeçalho ou na abertura da matrícula (ex.: "216.431"), como está no documento. NUNCA use o CNM (Código Nacional de Matrícula, no formato 000000.0.0000000-00): ele vai somente no campo cnm.
- endereco_completo: monte a partir da descrição do imóvel (bloco "IMÓVEL" e averbações de endereço), com tudo o que existir no documento: tipo e número da unidade (ex.: "Apartamento 904"), bloco ou torre, logradouro, número do prédio, bairro ou subdistrito e cidade/UF. Exemplo: "Rua Antonio do Campo, nº 883, Apartamento 904, Torre C, Santo Amaro, São Paulo/SP". O número da unidade e o bloco/torre são obrigatórios quando constarem na matrícula. Só use null se o documento não trouxer logradouro.
- proprietario_atual_documento: CPF ou CNPJ do proprietário ATUAL. Se o ato que o torna proprietário disser apenas "já qualificado(a)", procure a qualificação dele em atos anteriores (por exemplo, no registro da alienação fiduciária, onde a Caixa Econômica Federal aparece com o CNPJ) e copie o número exatamente como escrito. Só use null se o número não aparecer em nenhum ponto do documento.
- cartorio_nome: nome do cartório como está no cabeçalho ou no carimbo (ex.: "14º Oficial de Registro de Imóveis de São Paulo").
- comarca_uf: cidade da comarca e UF no formato "Cidade/UF" (ex.: "São Paulo/SP"). Tire do cabeçalho do cartório ("Comarca de São Paulo", "Registro de Imóveis de São Paulo"). Se o documento disser "nesta Capital" e o cartório for de São Paulo, use "São Paulo/SP". Só use null se nenhum trecho do documento indicar a comarca.

NÚMERO DE CONTRIBUINTE DO IPTU — aparece como "contribuinte nº", "inscrição municipal", "inscrição cadastral", "cadastro municipal" ou "lançado pelo contribuinte". Em São Paulo tem 11 dígitos, no formato 000.000.0000-0. Há dois tipos, que não podem ser confundidos:
- numero_contribuinte: o número da PRÓPRIA UNIDADE (apartamento). Costuma vir em averbação posterior à construção. Se houver mais de um ao longo do tempo, use o mais recente. Copie como escrito.
- contribuinte_area_maior: o número do TERRENO ou do prédio antes da individualização, indicado por "em área maior", "em maior porção" ou citado só na descrição do terreno. Se houver vários, separe por ponto e vírgula.
- Se só existir o do terreno, numero_contribuinte é null. Na dúvida, use null e explique em alertas.
- Contribuinte de vaga com matrícula própria não entra. NUNCA use número de matrícula, CNM, CPF, CNPJ, protocolo ou guia.
- contribuinte_trecho_fonte: copie o trecho curto (até 200 caracteres) de onde tirou o número.

FRAÇÃO IDEAL:
- fracao_ideal: a fração ideal da unidade no terreno, copiada como escrita, mantendo o sinal de porcentagem se houver (ex.: "0,4321%", "0,004321"). Se não constar, null.

CARACTERÍSTICAS DA UNIDADE — preencha SOMENTE com o que estiver escrito na matrícula. Se não estiver escrito, use null. Nunca deduza por padrão de mercado ou pelo tipo do imóvel.

- cep: CEP do imóvel no formato "00000-000". Se não constar, null.
- em_condominio: true se a unidade integra condomínio edilício (unidade autônoma, fração ideal, instituição/especificação ou convenção de condomínio); false se for imóvel isolado; null se não for possível afirmar.
- quantidade_dormitorios: número de dormitórios/quartos da unidade; suíte conta como dormitório.
- quantidade_banheiros: número de banheiros descritos, incluindo os das suítes. Lavabo e WC de serviço não somam; se existirem, registre em alertas.
- quantidade_vagas: número de vagas vinculadas à unidade NESTA matrícula. Vaga com matrícula própria não soma; registre em alertas. Se quantidade_vagas >= 1, vaga_garagem deve ser true.
- possui_elevador: true apenas se a matrícula mencionar elevador. Se não mencionar, null (nunca false por ausência de menção).
- data_averbacao_construcao: data (DD/MM/AAAA) do ato de averbação da construção ou habite-se da unidade ou do edifício.
- data_instituicao_condominio: data (DD/MM/AAAA) do registro de instituição/especificação do condomínio.
`;

const RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    numero_matricula: { type: "STRING", nullable: true },
    cnm: { type: "STRING", nullable: true },
    cartorio_nome: { type: "STRING", nullable: true },
    comarca_uf: { type: "STRING", nullable: true },
    selo_digital: { type: "STRING", nullable: true },
    data_certidao: { type: "STRING", nullable: true },
    tipo_imovel: { type: "STRING", nullable: true },
    endereco_completo: { type: "STRING", nullable: true },
    numero_contribuinte: { type: "STRING", nullable: true },
    contribuinte_area_maior: { type: "STRING", nullable: true },
    contribuinte_trecho_fonte: { type: "STRING", nullable: true },
    fracao_ideal: { type: "STRING", nullable: true },
    area_privativa_m2: { type: "STRING", nullable: true },
    area_total_m2: { type: "STRING", nullable: true },
    area_comum_m2: { type: "STRING", nullable: true },
    area_comum_coberta_m2: { type: "STRING", nullable: true },
    area_comum_descoberta_m2: { type: "STRING", nullable: true },
    area_vaga_garagem_m2: { type: "STRING", nullable: true },
    area_total_declarada_m2: { type: "STRING", nullable: true },
    area_total_edificada_m2: { type: "STRING", nullable: true },
    area_construida_m2: { type: "STRING", nullable: true },
    area_terreno_m2: { type: "STRING", nullable: true },
    area_trecho_fonte: { type: "STRING", nullable: true },
    vaga_garagem: { type: "BOOLEAN", nullable: true },
    cep: { type: "STRING", nullable: true },
    em_condominio: { type: "BOOLEAN", nullable: true },
    quantidade_dormitorios: { type: "INTEGER", nullable: true },
    quantidade_banheiros: { type: "INTEGER", nullable: true },
    quantidade_vagas: { type: "INTEGER", nullable: true },
    possui_elevador: { type: "BOOLEAN", nullable: true },
    data_averbacao_construcao: { type: "STRING", nullable: true },
    data_instituicao_condominio: { type: "STRING", nullable: true },
    proprietario_atual_nome: { type: "STRING", nullable: true },
    proprietario_atual_documento: { type: "STRING", nullable: true },
    imovel_pertence_caixa: { type: "BOOLEAN", nullable: true },
    matricula_origem: { type: "STRING", nullable: true },
    programa_habitacional: { type: "STRING", nullable: true },
    historico_atos_relevantes: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          codigo: { type: "STRING" },
          data: { type: "STRING" },
          tipo: { type: "STRING" },
          resumo: { type: "STRING" }
        }
      }
    },
    onus_ativos: { type: "ARRAY", items: { type: "STRING" } },
    onus_cancelados: { type: "ARRAY", items: { type: "STRING" } },
    valores_mencionados: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          tipo: { type: "STRING" },
          valor: { type: "STRING" }
        }
      }
    },
    alertas: { type: "ARRAY", items: { type: "STRING" } },
    confianca_extracao: { type: "STRING", enum: ["alta", "media", "baixa"] }
  },
  required: [
    "numero_matricula", "tipo_imovel", "comarca_uf", "endereco_completo",
    "numero_contribuinte", "contribuinte_area_maior", "fracao_ideal",
    "area_privativa_m2", "imovel_pertence_caixa", "confianca_extracao"
  ]
};

async function callGeminiWithRetry(url, body, headers, maxRetries = 2) {
  const fim = Date.now() + TEMPO_MAXIMO_MS;
  let lastResponse;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const resta = fim - Date.now();
    if (attempt > 0 && resta < 5000) break;
    const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(Math.max(1, resta)) });
    if (response.status !== 429 && response.status !== 500 && response.status !== 503) {
      return response;
    }
    lastResponse = response;
    if (attempt < maxRetries) {
      const waitMs = 1500 * Math.pow(2, attempt);
      await new Promise(r => setTimeout(r, waitMs));
    }
  }
  return lastResponse;
}

function pareceSerPdfValido(fileBase64) {
  try {
    const amostra = Buffer.from(fileBase64.slice(0, 40), 'base64').toString('utf-8');
    return amostra.startsWith('%PDF');
  } catch {
    return false;
  }
}

// Só age se LIMITE_DIARIO_GEMINI estiver configurado. Se o banco falhar
// ao verificar, DEIXA PASSAR (fail-open) — uma falha no monitoramento
// nunca deve travar o produto principal.
async function verificarLimiteDiario() {
  if (!sql || !LIMITE_DIARIO_GEMINI) return { bloqueado: false, totalHoje: 0 };
  try {
    const hoje = new Date().toISOString().slice(0, 10);
    const resultado = await sql`SELECT total_chamadas FROM uso_gemini WHERE data = ${hoje}`;
    const totalHoje = resultado[0]?.total_chamadas || 0;
    return { bloqueado: totalHoje >= LIMITE_DIARIO_GEMINI, totalHoje };
  } catch (err) {
    console.error('Falha ao checar limite diário (permitindo chamada):', err.message);
    return { bloqueado: false, totalHoje: 0 };
  }
}

// Registra a chamada pro contador. Silenciosamente ignora erro — nunca
// derruba a resposta principal por causa disso.
async function registrarChamadaGemini(sucesso) {
  if (!sql) return;
  try {
    const hoje = new Date().toISOString().slice(0, 10);
    await sql`
      INSERT INTO uso_gemini (data, total_chamadas, total_sucesso, total_erro)
      VALUES (${hoje}, 1, ${sucesso ? 1 : 0}, ${sucesso ? 0 : 1})
      ON CONFLICT (data) DO UPDATE SET
        total_chamadas = uso_gemini.total_chamadas + 1,
        total_sucesso = uso_gemini.total_sucesso + ${sucesso ? 1 : 0},
        total_erro = uso_gemini.total_erro + ${sucesso ? 0 : 1}
    `;
  } catch (err) {
    console.error('Falha ao registrar uso (não afeta a resposta):', err.message);
  }
}

// "0,4321%" -> 0.004321 | "0,004321" -> 0.004321 | formato estranho -> null
function fracaoDecimal(v) {
  if (v == null || String(v).includes('/')) return null;
  const m = String(v).match(/\d[\d.]*(?:,\d+)?/);
  if (!m) return null;
  let n = m[0].includes(',') ? Number(m[0].replace(/\./g, '').replace(',', '.')) : Number(m[0]);
  if (/%|por\s+cento/i.test(String(v))) n /= 100;
  return Number.isFinite(n) && n > 0 && n <= 1 ? n : null;
}

// Versão só com dígitos, usada para procurar em iptu_apartamentos.
function conferirContribuinte(p) {
  const dig = (v) => String(v ?? '').replace(/\D/g, '');
  const unidade = dig(p.numero_contribuinte);
  const terreno = String(p.contribuinte_area_maior ?? '').split(';').map(dig).filter(Boolean);
  p.numero_contribuinte_limpo = null;
  if (unidade && terreno.includes(unidade)) {
    p.numero_contribuinte = null;
    p.alertas.push('O contribuinte lido é o do terreno (área maior), não o da unidade.');
  } else if (unidade.length === 11) {
    p.numero_contribuinte_limpo = unidade;
  } else if (unidade) {
    p.alertas.push(`Contribuinte com ${unidade.length} dígitos (esperado: 11); não será usado na busca.`);
  } else if (terreno.length) {
    p.alertas.push('A matrícula traz só o contribuinte do terreno (área maior).');
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Método não permitido' });
  }

  const expectedKey = process.env.APP_ACCESS_KEY;
  if (expectedKey) {
    const providedKey = req.headers['x-app-key'];
    if (providedKey !== expectedKey) {
      return res.status(401).json({ error: 'Chave de acesso inválida ou ausente. Confirme a chave com quem coordena o teste.' });
    }
  }

  const { fileBase64 } = req.body || {};
  if (!fileBase64) {
    return res.status(400).json({ error: 'Nenhum arquivo enviado' });
  }

  if (!pareceSerPdfValido(fileBase64)) {
    return res.status(400).json({ error: 'O arquivo enviado não parece ser um PDF válido.' });
  }

  // Só bloqueia se LIMITE_DIARIO_GEMINI estiver configurado — sem essa
  // env var, este trecho não muda nada.
  const { bloqueado, totalHoje } = await verificarLimiteDiario();
  if (bloqueado) {
    return res.status(429).json({
      error: `Limite diário de ${LIMITE_DIARIO_GEMINI} chamadas ao Gemini atingido (${totalHoje} hoje). Ajuste LIMITE_DIARIO_GEMINI na Vercel ou aguarde o próximo dia.`
    });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: 'GEMINI_API_KEY não configurada no servidor' });
  }

  const modelo = process.env.GEMINI_MODEL || 'gemini-3.1-flash-lite';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelo}:generateContent`;
  const headers = { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey };

  try {
    const response = await callGeminiWithRetry(url, {
      contents: [{
        parts: [
          { text: SYSTEM_PROMPT + "\n\nExtraia os dados deste documento conforme o schema fornecido." },
          { inline_data: { mime_type: 'application/pdf', data: fileBase64 } }
        ]
      }],
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema: RESPONSE_SCHEMA,
        temperature: 0,
        maxOutputTokens: 8192
      }
    }, headers);

    // Registra a tentativa (sucesso = resposta HTTP OK do Gemini),
    // independente do que acontecer no parsing abaixo.
    await registrarChamadaGemini(response.ok);

    if (response.status === 429) {
      return res.status(429).json({ error: 'Limite de requisições do Gemini atingido. Aguarde cerca de 1 minuto e tente novamente.' });
    }
    if (response.status === 500 || response.status === 503) {
      return res.status(502).json({ error: 'API do Gemini instável no momento. Tente novamente em alguns segundos.' });
    }

    const data = await response.json();

    if (data.error) {
      return res.status(500).json({ error: "Erro na API do Google: " + data.error.message });
    }

    const candidate = data.candidates && data.candidates[0];
    const text = candidate?.content?.parts?.[0]?.text;

    if (!text) {
      return res.status(502).json({
        error: "A IA não retornou texto. finishReason: " + (candidate && candidate.finishReason)
      });
    }

    const jsonStr = text.replace(/```json|```/g, '').trim();

    let parsed;
    try {
      parsed = JSON.parse(jsonStr);
    } catch (e) {
      // Sem conteúdo da matrícula no log (LGPD): só o motivo e o tamanho
      console.error("Resposta da IA não veio em JSON válido. finishReason:", candidate.finishReason, "| caracteres:", jsonStr.length);
      return res.status(502).json({ error: "Resposta da IA não veio em JSON válido. Tente novamente; se repetir, verifique os logs do servidor." });
    }

    // Validações determinísticas pós-extração (extração v1.1.3)
    const numBR = (v) => {
      if (v == null) return null;
      const t = String(v).replace(/[^\d,.\-]/g, '');
      if (!t) return null;
      const milhar = /^\d{1,3}(\.\d{3})+$/.test(t) && !(Number(t) >= 15);
      const n = Number(t.includes(',') || milhar ? t.replace(/\./g, '').replace(',', '.') : t);
      return Number.isFinite(n) ? n : null;
    };
    parsed.alertas = Array.isArray(parsed.alertas) ? parsed.alertas : [];
    if (parsed.numero_matricula && /^\d{6}\.\d\.\d{7}-\d{2}$/.test(String(parsed.numero_matricula).trim())) {
      if (!parsed.cnm) parsed.cnm = parsed.numero_matricula;
      parsed.numero_matricula = null;
      parsed.alertas.push('Número lido como matrícula era o CNM; número da matrícula não identificado. Revisão manual.');
      parsed.confianca_extracao = 'baixa';
    }

    conferirContribuinte(parsed);
    parsed._fracao_ideal_decimal = fracaoDecimal(parsed.fracao_ideal);

    // Áreas: total recalculado a partir dos componentes (extração v1.2.0)
    const decs = (v) => { const m = String(v ?? '').match(/,(\d+)/); return m ? m[1].length : 0; };
    const fmtBR = (n, d) => n.toLocaleString('pt-BR', { minimumFractionDigits: d, maximumFractionDigits: d });
    const priv = numBR(parsed.area_privativa_m2);
    const cob = numBR(parsed.area_comum_coberta_m2);
    const desc = numBR(parsed.area_comum_descoberta_m2);
    const vaga = numBR(parsed.area_vaga_garagem_m2);
    const comTot = numBR(parsed.area_comum_m2);
    const decl = numBR(parsed.area_total_declarada_m2);
    const edif = numBR(parsed.area_total_edificada_m2);

    // v1.2.2: com garagem separada e só o total da área comum, soma os dois
    // (antes a área comum era descartada). Se o total declarado já fecha
    // sem a garagem, ela está dentro da área comum e não soma de novo.
    let comum;
    if (cob != null || desc != null) {
      comum = (cob || 0) + (desc || 0) + (vaga || 0);
    } else if (comTot != null) {
      const vagaJaInclusa = decl != null && Math.abs(decl - (priv + comTot)) <= 0.05;
      comum = vagaJaInclusa ? comTot : comTot + (vaga || 0);
    } else {
      comum = vaga;
    }

    parsed._areas = { privativa: priv, comum_coberta: cob, comum_descoberta: desc, vaga_garagem: vaga, comum_total: comum, total_declarada: decl, total_edificada: edif, conferencia: null };
    if (priv != null && comum != null) {
      const calc = priv + comum;
      const d = Math.max(3, decs(parsed.area_privativa_m2), decs(parsed.area_comum_coberta_m2), decs(parsed.area_comum_descoberta_m2), decs(parsed.area_vaga_garagem_m2), decs(parsed.area_comum_m2));
      parsed.area_total_m2 = fmtBR(calc, d);
      // v1.2.1: o total declarado pode ser a área edificada (sem partes descobertas)
      const edifCands = cob != null ? [priv + cob, vaga != null ? priv + cob + vaga : null].filter(x => x != null) : [];
      if (decl == null) {
        parsed._areas.conferencia = 'sem total declarado';
      } else if (Math.abs(decl - calc) <= 0.05) {
        parsed._areas.conferencia = 'confere';
      } else if (edifCands.some(x => Math.abs(decl - x) <= 0.05)) {
        parsed._areas.conferencia = 'confere (total declarado = área edificada)';
        parsed.alertas.push(`Total declarado de ${parsed.area_total_declarada_m2} m² corresponde à área edificada, sem partes descobertas; área total com as partes descobertas: ${parsed.area_total_m2} m².`);
      } else {
        parsed._areas.conferencia = 'diverge';
        parsed.alertas.push(`Área total calculada (${parsed.area_total_m2} = privativa + comuns) difere da declarada (${parsed.area_total_declarada_m2}). Revisão manual.`);
        parsed.confianca_extracao = 'baixa';
      }
    } else if (decl != null) {
      parsed.area_total_m2 = parsed.area_total_declarada_m2;
      parsed._areas.conferencia = 'sem componentes';
      parsed.alertas.push('Área total copiada do documento, sem componentes para conferência.');
      if (parsed.confianca_extracao === 'alta') parsed.confianca_extracao = 'media';
    } else {
      parsed._areas.conferencia = 'nao conferida';
      parsed.alertas.push('Áreas comuns e total declarado não identificados; área total não conferida. Revisão manual.');
      parsed.confianca_extracao = 'baixa';
    }
    if (edif != null && parsed.area_total_m2 && Math.abs(edif - numBR(parsed.area_total_m2)) > 0.05) {
      parsed.alertas.push(`Área total edificada, sem partes descobertas: ${parsed.area_total_edificada_m2} m².`);
    }
    const tot = numBR(parsed.area_total_m2);
    if (priv != null && tot != null && tot <= priv + 0.005) {
      parsed.alertas.push(`Área total (${parsed.area_total_m2}) menor ou igual à privativa (${parsed.area_privativa_m2}). Revisão manual.`);
      parsed.confianca_extracao = 'baixa';
    }
    if (!parsed.endereco_completo) {
      parsed.alertas.push('Endereço não identificado. Revisão manual.');
      if (parsed.confianca_extracao === 'alta') parsed.confianca_extracao = 'media';
    }

    if (!parsed.proprietario_atual_documento && /CAIXA ECON[OÔ]MICA FEDERAL/i.test(parsed.proprietario_atual_nome || '')) {
      parsed.proprietario_atual_documento = '00.360.305/0001-04';
      parsed.alertas.push('CNPJ da Caixa Econômica Federal preenchido por tabela de referência (proprietário atual identificado como CAIXA).');
    }

    parsed._meta_extracao = {
      versao_extracao: VERSAO_EXTRACAO,
      modelo_ia: modelo,
      extraido_em: new Date().toISOString(),
      commit_sha: process.env.VERCEL_GIT_COMMIT_SHA || null,
    };
    return res.status(200).json(parsed);
  } catch (error) {
    if (error.name === 'TimeoutError' || error.name === 'AbortError') {
      await registrarChamadaGemini(false);
      return res.status(504).json({ error: 'A leitura da matrícula passou do tempo limite. Tente novamente.', codigo: 'TEMPO_ESGOTADO' });
    }
    console.error("Falha ao processar extração:", error);
    return res.status(500).json({ error: "Falha ao processar dados: " + error.message });
  }
}
