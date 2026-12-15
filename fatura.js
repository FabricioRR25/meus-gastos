// Importação de fatura: lê PDF (texto ou imagem) ou print, faz OCR no
// navegador e concilia com as compras que vieram das notificações.
// Nada do arquivo sai do computador; só as linhas confirmadas vão ao banco.

const PDFJS_WORKER =
  "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.worker.min.mjs";
const DIA = 24 * 60 * 60 * 1000;
const IMPORTAVEIS = ["compra", "encargo", "estorno"];

const { db, carregar, moeda } = window.gastos;
const $ = (id) => document.getElementById(id);
const dataCurta = new Intl.DateTimeFormat("pt-BR", {
  day: "2-digit",
  month: "2-digit",
  year: "2-digit",
});

let analise = null;

// ---------------------------------------------------------------------------
// Leitura do arquivo
// ---------------------------------------------------------------------------

function status(texto) {
  $("faturaStatus").textContent = texto;
}

function progresso(valor) {
  const barra = $("faturaProgresso");
  barra.classList.toggle("oculto", valor == null);
  if (valor != null) barra.value = valor;
}

// Devolve o texto lido e o formato, porque CSV e PDF/imagem são
// interpretados por caminhos diferentes.
async function lerArquivo(arquivo) {
  if (arquivo.type === "text/csv" || /\.csv$/i.test(arquivo.name)) {
    return { formato: "csv", texto: await arquivo.text() };
  }
  if (arquivo.type === "application/pdf" || /\.pdf$/i.test(arquivo.name)) {
    return { formato: "pdf", texto: await lerPdf(arquivo) };
  }
  const bitmap = await createImageBitmap(arquivo);
  const texto = await ocr([paraCanvas(bitmap, bitmap.width, bitmap.height)]);
  return { formato: "imagem", texto };
}

function paraCanvas(origem, largura, altura) {
  const canvas = document.createElement("canvas");
  canvas.width = largura;
  canvas.height = altura;
  canvas.getContext("2d").drawImage(origem, 0, 0);
  return canvas;
}

async function lerPdf(arquivo) {
  status("Abrindo o PDF...");
  const pdfjs = await import("pdfjs");
  pdfjs.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;

  const tarefa = pdfjs.getDocument({ data: await arquivo.arrayBuffer() });
  tarefa.onPassword = (responder, motivo) => {
    const errada = motivo === pdfjs.PasswordResponses.INCORRECT_PASSWORD;
    const senha = prompt(
      errada ? "Senha incorreta. Tente de novo:" : "Este PDF tem senha. Digite:",
    );
    if (senha === null) tarefa.destroy();
    else responder(senha);
  };
  const pdf = await tarefa.promise;

  // 1) PDF com texto de verdade: não precisa de OCR.
  let texto = "";
  for (let n = 1; n <= pdf.numPages; n++) {
    const pagina = await pdf.getPage(n);
    texto += linhasDoTexto(await pagina.getTextContent()) + "\n";
  }
  if (/\d{2}\/\d{2}/.test(texto) && texto.replace(/\s/g, "").length > 200) {
    return texto;
  }

  // 2) PDF que é só imagem: faz OCR na imagem original, não nas páginas,
  //    porque as páginas podem mostrar faixas sobrepostas do mesmo print.
  const imagens = await imagensDoPdf(pdfjs, pdf);
  if (imagens.length) return ocr(imagens);

  // 3) Último recurso: renderiza cada página.
  const paginas = [];
  for (let n = 1; n <= pdf.numPages; n++) {
    const pagina = await pdf.getPage(n);
    const viewport = pagina.getViewport({ scale: 2 });
    const canvas = document.createElement("canvas");
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    await pagina.render({ canvasContext: canvas.getContext("2d"), viewport })
      .promise;
    paginas.push(canvas);
  }
  return ocr(paginas);
}

function linhasDoTexto(conteudo) {
  const linhas = [];
  for (const item of conteudo.items) {
    if (!item.str || !item.str.trim()) continue;
    const y = item.transform[5];
    let linha = linhas.find((l) => Math.abs(l.y - y) <= 2);
    if (!linha) {
      linha = { y, itens: [] };
      linhas.push(linha);
    }
    linha.itens.push(item);
  }
  return linhas
    .sort((a, b) => b.y - a.y)
    .map((l) =>
      l.itens
        .sort((a, b) => a.transform[4] - b.transform[4])
        .map((i) => i.str)
        .join(" "),
    )
    .join("\n");
}

async function imagensDoPdf(pdfjs, pdf) {
  const vistas = new Set();
  const canvases = [];
  for (let n = 1; n <= pdf.numPages; n++) {
    const pagina = await pdf.getPage(n);
    const ops = await pagina.getOperatorList();
    for (let i = 0; i < ops.fnArray.length; i++) {
      if (ops.fnArray[i] !== pdfjs.OPS.paintImageXObject) continue;
      const nome = ops.argsArray[i][0];
      const objs = nome.startsWith("g_") ? pagina.commonObjs : pagina.objs;
      const img = await new Promise((ok) => objs.get(nome, ok));
      if (!img || img.width < 300) continue;
      const canvas = imagemParaCanvas(img);
      if (!canvas) continue;
      const assinatura = `${img.width}x${img.height}:${miniatura(canvas)}`;
      if (vistas.has(assinatura)) continue;
      vistas.add(assinatura);
      canvases.push(canvas);
    }
  }
  return canvases;
}

function imagemParaCanvas(img) {
  if (img.bitmap) return paraCanvas(img.bitmap, img.width, img.height);
  if (!img.data) return null;
  const { width: w, height: h, data } = img;
  let rgba;
  if (data.length === w * h * 4) {
    rgba = new Uint8ClampedArray(data);
  } else if (data.length === w * h * 3) {
    rgba = new Uint8ClampedArray(w * h * 4);
    for (let p = 0, q = 0; p < data.length; p += 3, q += 4) {
      rgba[q] = data[p];
      rgba[q + 1] = data[p + 1];
      rgba[q + 2] = data[p + 2];
      rgba[q + 3] = 255;
    }
  } else {
    return null;
  }
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  canvas.getContext("2d").putImageData(new ImageData(rgba, w, h), 0, 0);
  return canvas;
}

function miniatura(canvas) {
  const mini = document.createElement("canvas");
  mini.width = 16;
  mini.height = 16;
  mini.getContext("2d").drawImage(canvas, 0, 0, 16, 16);
  return mini.toDataURL();
}

async function ocr(canvases) {
  status("Carregando o OCR (na primeira vez baixa uns 15 MB)...");
  progresso(0);
  const worker = await Tesseract.createWorker("por", 1, {
    logger: (m) => {
      if (m.status === "recognizing text") progresso(m.progress);
    },
  });
  // PSM 6 = um bloco único: lê a tabela linha a linha, sem separar colunas.
  await worker.setParameters({
    tessedit_pageseg_mode: "6",
    preserve_interword_spaces: "1",
  });
  let texto = "";
  try {
    for (const [i, canvas] of canvases.entries()) {
      status(`Lendo a imagem ${i + 1} de ${canvases.length}...`);
      const { data } = await worker.recognize(canvas);
      texto += data.text + "\n";
    }
  } finally {
    await worker.terminate();
    progresso(null);
  }
  return texto;
}

// ---------------------------------------------------------------------------
// Interpretação do texto
// ---------------------------------------------------------------------------

const reDinheiro = /(-?)\s?(\d+(?:\.\d{3})*,\d{2})(?!\d)/g;

// A última coluna é o valor em R$, sempre com centavos. O OCR às vezes
// perde a vírgula ("R$ 5345") ou a troca por ponto ("R$ 53.45"): nesses
// casos a vírgula só pode estar antes dos dois últimos dígitos.
function corrigirValorFinal(resto) {
  const m = resto.match(/(R\$\s*-?\s*)([\d.]+)\s*$/);
  if (!m) return { texto: resto, corrigido: false };
  let numero = null;
  if (/^\d+\.\d{2}$/.test(m[2])) numero = m[2].replace(".", ",");
  else if (/^\d{3,}$/.test(m[2])) numero = `${m[2].slice(0, -2)},${m[2].slice(-2)}`;
  if (!numero) return { texto: resto, corrigido: false };
  return { texto: resto.slice(0, m.index) + m[1] + numero, corrigido: true };
}

function paraNumero(sinal, texto) {
  const v = Number(texto.replace(/\./g, "").replace(",", "."));
  return sinal ? -v : v;
}

function ultimoValor(texto) {
  const todos = [...texto.matchAll(reDinheiro)];
  if (!todos.length) return null;
  const ultimo = todos[todos.length - 1];
  return paraNumero(ultimo[1], ultimo[2]);
}

// Erros comuns de OCR em datas: O no lugar de 0, l ou I no lugar de 1.
function lerData(linha) {
  const inicio = linha.replace(/^[^\dOoIl]{0,3}/, "");
  const cabeca = inicio
    .slice(0, 7)
    .replace(/[Oo]/g, "0")
    .replace(/[Il]/g, "1");
  const m = cabeca.match(/^(\d{2})\s?\/\s?(\d{2})/);
  if (!m) return null;
  const dia = Number(m[1]);
  const mes = Number(m[2]);
  if (dia < 1 || dia > 31 || mes < 1 || mes > 12) return null;
  return { dia, mes, resto: inicio.slice(m[0].length).trim() };
}

// "Loja - Parcela 3/10" ou "Pix no Crédito - Fulano - 5/6".
const reParcela = /\s*-\s*(?:Parcela\s+)?(\d{1,2})\s*\/\s*(\d{1,2})\s*$/i;

function extrairParcela(historico) {
  const m = historico.match(reParcela);
  if (!m) return null;
  const n = Number(m[1]);
  const total = Number(m[2]);
  if (total < 2 || n < 1 || n > total) return null;
  return { n, total, nome: historico.slice(0, m.index).trim() };
}

function normalizarNome(texto) {
  return texto
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}

function somarMeses(data, meses) {
  const alvo = new Date(data.getFullYear(), data.getMonth() + meses, 1);
  const ultimo = new Date(alvo.getFullYear(), alvo.getMonth() + 1, 0).getDate();
  return new Date(alvo.getFullYear(), alvo.getMonth(), Math.min(data.getDate(), ultimo));
}

// Marca o item como parcela "n de total" e calcula a chave que liga as
// parcelas da mesma compra entre faturas diferentes.
function marcarParcela(it, cartao) {
  if (it.tipo !== "compra") return;
  const p = extrairParcela(it.historico);
  if (!p) return;
  it.parcelaNum = p.n;
  it.parcelasTotal = p.total;
  it.nomeBase = p.nome;
  it.grupo = [cartao || "", normalizarNome(p.nome), p.total].join("|");
}

// Bradesco: a parcela vem só com a data original da compra, sem "n/total".
// A data original se repete todo mês, então ela é a chave do grupo; o
// número e o total vêm de uma fatura anterior ou de quem está importando.
function marcarParcelaSemContagem(it, cartao, extrato) {
  if (!it.parcela || it.parcelaNum) return;
  it.pedeContagem = true;
  it.nomeBase = it.historico;
  it.grupo = [cartao || "", normalizarNome(it.historico), "c" + isoData(it.data)].join("|");
  const meses =
    (extrato.getFullYear() - it.data.getFullYear()) * 12 +
    extrato.getMonth() - it.data.getMonth();
  it.parcelaEstimada = Math.max(1, meses);
}

function classificar(historico, valor) {
  const h = historico.toUpperCase();
  if (/SALDO\s+ANTERIOR/.test(h)) return "saldo_anterior";
  // Dívida antiga refinanciada: o crédito e as parcelas não são gasto novo.
  if (/PARCELAMENTO\s+DE\s+FATURA/.test(h)) return "parcelamento_fatura";
  if (valor < 0 && /PAG/.test(h)) return "pagamento_fatura";
  if (valor < 0) return "estorno";
  if (/^IOF|JUROS|ENCARGO|MULTA|ANUIDADE|TARIFA/.test(h)) return "encargo";
  return "compra";
}

function interpretarFatura(texto) {
  const linhas = texto
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean);

  const mData = texto.match(/Data:?\s*(\d{2})\/(\d{2})\/(\d{4})/i);
  const hoje = new Date();
  const extrato = mData
    ? new Date(Number(mData[3]), Number(mData[2]) - 1, Number(mData[1]))
    : new Date(hoje.getFullYear(), hoje.getMonth(), hoje.getDate());

  const mCartao =
    texto.match(/X{4}[.\s]*X{4}[.\s]*X{4}[.\s]*(\d{4})/i) ||
    texto.match(/final\s*(\d{4})/i);
  const cartao = mCartao ? mCartao[1] : null;

  let total = null;
  const itens = [];
  for (const linha of linhas) {
    if (/total\s+para/i.test(linha)) {
      total = ultimoValor(corrigirValorFinal(linha).texto);
      continue;
    }
    const data = lerData(linha);
    if (!data) continue;
    const ajuste = corrigirValorFinal(data.resto);
    data.resto = ajuste.texto;
    const valores = [...data.resto.matchAll(reDinheiro)];
    if (!valores.length) continue;
    const ultimo = valores[valores.length - 1];
    const valor = paraNumero(ultimo[1], ultimo[2]);

    const iUsd = data.resto.search(/\bU\s?S\s?[D$]/i);
    const fimHistorico = iUsd > 0 ? iUsd : valores[0].index;
    const historico = data.resto
      .slice(0, fimHistorico)
      .replace(/[\s|_—–-]+$/, "")
      .trim();

    // Data sem ano: se cair depois da data do extrato, é do ano anterior.
    let ano = extrato.getFullYear();
    const depois =
      data.mes - 1 > extrato.getMonth() ||
      (data.mes - 1 === extrato.getMonth() && data.dia > extrato.getDate());
    if (depois) ano--;
    const dataCompra = new Date(ano, data.mes - 1, data.dia);

    const tipo = classificar(historico, valor);
    // Data muito anterior ao extrato numa fatura aberta = parcela.
    const parcela = tipo === "compra" && extrato - dataCompra > 45 * DIA;
    const it = {
      linha,
      data: dataCompra,
      historico,
      valor,
      tipo,
      parcela,
      // Parcela antiga entra no mês do extrato, não no mês da compra.
      quando: parcela ? extrato : dataCompra,
      valorCorrigido: ajuste.corrigido,
    };
    marcarParcela(it, cartao);
    marcarParcelaSemContagem(it, cartao, extrato);
    itens.push(it);
  }

  // A fatura fechada traz o vencimento; o extrato "em aberto" do app não.
  const mVenc = texto.match(/vencimento:?\s*(\d{2})\/(\d{2})\/(\d{4})/i);
  const vencimento = mVenc
    ? new Date(Number(mVenc[3]), Number(mVenc[2]) - 1, Number(mVenc[1]))
    : null;

  const soma = Math.round(itens.reduce((s, i) => s + i.valor, 0) * 100) / 100;
  return { formato: "pdf", extrato, vencimento, cartao, total, soma, itens };
}

// ---------------------------------------------------------------------------
// CSV exportado pelo app do Nubank: date,title,amount
// ---------------------------------------------------------------------------

function dividirCsv(linha, sep) {
  const campos = [];
  let atual = "";
  let aspas = false;
  for (let i = 0; i < linha.length; i++) {
    const c = linha[i];
    if (aspas) {
      if (c !== '"') atual += c;
      else if (linha[i + 1] === '"') atual += linha[++i];
      else aspas = false;
    } else if (c === '"') {
      aspas = true;
    } else if (c === sep) {
      campos.push(atual);
      atual = "";
    } else {
      atual += c;
    }
  }
  campos.push(atual);
  return campos.map((c) => c.trim());
}

// "80,08", "- 592,00", "1.234,56" ou "80.08".
function valorCsv(texto) {
  let t = texto.replace(/\s|R\$/gi, "");
  const negativo = t.startsWith("-");
  t = t.replace(/^[-+]/, "");
  if (!/^[\d.,]+$/.test(t)) return null;
  const v = t.includes(",")
    ? Number(t.replace(/\./g, "").replace(",", "."))
    : Number(t);
  if (!Number.isFinite(v)) return null;
  return negativo ? -v : v;
}

function dataCsv(texto) {
  let m = texto.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  m = texto.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
  if (m) return new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]));
  return null;
}

function interpretarCsv(texto, nomeArquivo) {
  const linhas = texto
    .replace(/^﻿/, "")
    .split(/\r?\n/)
    .filter((l) => l.trim());
  if (!linhas.length) throw new Error("O CSV está vazio.");

  const cab = linhas[0];
  const sep = cab.split(";").length > cab.split(",").length ? ";" : ",";
  const colunas = dividirCsv(cab, sep).map((c) => c.toLowerCase());
  const coluna = (re) => colunas.findIndex((c) => re.test(c));
  const iData = coluna(/^(date|data)/);
  const iTitulo = coluna(/^(title|descri|hist|estabelecimento)/);
  const iValor = coluna(/^(amount|valor)/);
  if (iData < 0 || iTitulo < 0 || iValor < 0) {
    throw new Error(
      "Não reconheci as colunas do CSV. Use o CSV exportado pelo app do " +
        "Nubank (colunas date, title e amount).",
    );
  }

  const itens = [];
  for (const linha of linhas.slice(1)) {
    const campos = dividirCsv(linha, sep);
    const data = dataCsv(campos[iData] || "");
    const valor = valorCsv(campos[iValor] || "");
    const historico = (campos[iTitulo] || "").replace(/\s+/g, " ").trim();
    if (!data || valor == null || !historico) continue;
    const it = {
      linha,
      data,
      historico,
      valor,
      tipo: classificar(historico, valor),
      // O Nubank já lança cada parcela com a data do ciclo dela.
      quando: data,
    };
    marcarParcela(it, null);
    it.parcela = !!it.parcelaNum;
    itens.push(it);
  }

  // O nome do arquivo traz o vencimento: Nubank_2027-01-06.csv.
  const mNome = nomeArquivo.match(/(\d{4})-(\d{2})-(\d{2})/);
  const extrato = mNome
    ? new Date(Number(mNome[1]), Number(mNome[2]) - 1, Number(mNome[3]))
    : itens.length
      ? new Date(Math.max(...itens.map((i) => i.data.getTime())))
      : new Date();

  const soma = Math.round(itens.reduce((s, i) => s + i.valor, 0) * 100) / 100;
  return {
    formato: "csv",
    extrato,
    vencimento: mNome ? extrato : null,
    vencimentoNoNome: !!mNome,
    cartao: null,
    total: null,
    soma,
    itens,
  };
}

// ---------------------------------------------------------------------------
// Conciliação com o banco
// ---------------------------------------------------------------------------

async function sha256(texto) {
  const bytes = new TextEncoder().encode(texto);
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(hash)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function isoData(d) {
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const dia = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${m}-${dia}`;
}

function meiaNoite(d) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function meioDia(d) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 12).toISOString();
}

// ---------------------------------------------------------------------------
// Vencimento: define o mês do pagamento de cada lançamento da fatura
// ---------------------------------------------------------------------------

// O dia do vencimento fica salvo por cartão, para sugerir na próxima fatura.
function chaveVencimento(fatura) {
  return `gastos.diaVencimento.${fatura.cartao || fatura.formato}`;
}

// Sem vencimento no arquivo: próximo dia salvo depois da data do extrato.
function sugerirVencimento(fatura) {
  if (fatura.vencimento) return;
  const dia = Number(localStorage.getItem(chaveVencimento(fatura)));
  if (!dia) return;
  const e = fatura.extrato;
  let d = new Date(e.getFullYear(), e.getMonth(), 1);
  if (dia <= e.getDate()) d = somarMeses(d, 1);
  const ultimo = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  fatura.vencimento = new Date(d.getFullYear(), d.getMonth(), Math.min(dia, ultimo));
  fatura.vencimentoSugerido = true;
}

// Parcela k vence (k - n) meses depois da parcela n desta fatura.
function vencimentoDaParcela(venc, it, k) {
  return meioDia(somarMeses(venc, k - it.parcelaNum));
}

// Parcelas previstas já gravadas por importações anteriores, sem vencimento.
function previstasSemVencimento(it) {
  if (!it.parcelaNum) return [];
  return (it.doGrupo || []).filter(
    (r) => r.prevista && !r.vence_em && r.parcela_num > it.parcelaNum,
  );
}

async function calcularHashes(fatura) {
  const contagem = new Map();
  const referencia = isoData(fatura.extrato).slice(0, 7);
  for (const it of fatura.itens) {
    const nome = it.historico.toUpperCase().replace(/[^A-Z0-9]/g, "");
    const base = [
      "fatura",
      fatura.cartao || "",
      isoData(it.data),
      nome,
      it.valor.toFixed(2),
    ].join("|");
    // Linhas idênticas na mesma fatura (dois cafés iguais) viram 1, 2...
    const n = (contagem.get(base) || 0) + 1;
    contagem.set(base, n);
    // Parcelas se repetem todo mês com a mesma data: o mês entra na chave.
    const sufixo = it.parcela ? `|ref:${referencia}` : "";
    it.hash = await sha256(`${base}|${n}${sufixo}`);
  }
}

function melhorPar(item, candidatas, cartao) {
  if (item.parcela || item.tipo === "estorno") return null;
  const centavos = Math.round(item.valor * 100);
  let melhor = null;
  let menorDistancia = Infinity;
  for (const c of candidatas) {
    if (Math.round(Number(c.valor) * 100) !== centavos) continue;
    if (c.cartao && cartao && c.cartao !== cartao) continue;
    const distancia = Math.abs(meiaNoite(new Date(c.recebido_em)) - item.data);
    if (distancia > DIA || distancia >= menorDistancia) continue;
    melhor = c;
    menorDistancia = distancia;
  }
  return melhor;
}

// Duas datas "do mesmo mês de parcela": tolera o ciclo da fatura variar
// alguns dias e a 1ª parcela vir com a data da compra.
const JANELA_PARCELA = 45 * DIA;

function perto(a, b) {
  return Math.abs(new Date(a) - new Date(b)) <= JANELA_PARCELA;
}

async function buscarParcelas(itens) {
  const grupos = [...new Set(itens.filter((i) => i.grupo).map((i) => i.grupo))];
  if (!grupos.length) return [];
  const { data, error } = await db
    .from("compras")
    .select("id,grupo_parcela,parcela_num,parcelas_total,valor,prevista,recebido_em,vence_em")
    .in("grupo_parcela", grupos);
  if (error) throw error;
  return data;
}

function calcularFuturas(it) {
  it.futuras = [];
  if (!it.parcelaNum || !it.parcelasTotal) return;
  for (let k = it.parcelaNum + 1; k <= it.parcelasTotal; k++) {
    const quando = somarMeses(it.quando, k - it.parcelaNum);
    const existe = it.doGrupo.some(
      (r) => r.parcela_num === k && perto(r.recebido_em, quando),
    );
    if (!existe) it.futuras.push({ k, quando });
  }
}

// Parcela sem "n/total" (Bradesco): deduz o número a partir de outra parcela
// da mesma compra já gravada, contando os meses entre as duas.
function deduzirContagem(it) {
  let ref = null;
  for (const r of it.doGrupo) {
    if (!r.parcela_num || !r.parcelas_total) continue;
    const dist = Math.abs(new Date(r.recebido_em) - it.quando);
    if (!ref || dist < ref.dist) ref = { r, dist };
  }
  if (!ref) return false;
  const meses = Math.round((it.quando - new Date(ref.r.recebido_em)) / (30.44 * DIA));
  const n = ref.r.parcela_num + meses;
  if (n < 1 || n > ref.r.parcelas_total) return false;
  it.parcelaNum = n;
  it.parcelasTotal = ref.r.parcelas_total;
  return true;
}

// O usuário informou "parcela n de total" na prévia.
function definirContagem(it, n, total) {
  const valido = n >= 1 && total >= 2 && n <= total;
  it.parcelaNum = valido ? n : undefined;
  it.parcelasTotal = valido ? total : undefined;
  calcularFuturas(it);
}

// Decide o que fazer com uma parcela da fatura e quais parcelas futuras
// ainda não existem no banco.
function conciliarParcela(it, existentes, usados, jaImportada) {
  const doGrupo = existentes.filter((r) => r.grupo_parcela === it.grupo);
  it.doGrupo = doGrupo;
  const centavos = Math.round(Math.abs(it.valor) * 100);

  if (it.pedeContagem && !deduzirContagem(it)) {
    // Primeira vez que esta compra aparece: a prévia pergunta n e total.
    it.futuras = [];
    it.acao = jaImportada ? "so_futuras" : "inserir";
    return;
  }
  it.pedeContagem = false;

  let par = null;
  for (const r of doGrupo) {
    if (usados.has(r.id) || r.parcela_num !== it.parcelaNum) continue;
    if (!perto(r.recebido_em, it.quando)) continue;
    const dif = Math.abs(Math.round(Number(r.valor) * 100) - centavos);
    if (!par || dif < par.dif) par = { r, dif };
  }
  if (par) usados.add(par.r.id);

  calcularFuturas(it);

  if (jaImportada || (par && !par.r.prevista)) {
    it.acao = it.futuras.length ? "so_futuras" : "existe";
  } else if (par) {
    it.acao = "confirmar_prevista";
    it.prevista = par.r;
  } else {
    it.acao = "inserir";
  }
}

async function analisar(fatura) {
  await calcularHashes(fatura);

  const importaveis = fatura.itens.filter((i) => IMPORTAVEIS.includes(i.tipo));
  const ja = new Set();
  // Já gravados antes de existir o vencimento: a reimportação completa.
  const semVencimento = new Set();
  if (importaveis.length) {
    const lista = importaveis.map((i) => i.hash).join(",");
    const { data, error } = await db
      .from("compras")
      .select("hash,hash_fatura,vence_em")
      .or(`hash.in.(${lista}),hash_fatura.in.(${lista})`);
    if (error) throw error;
    for (const r of data) {
      ja.add(r.hash);
      if (r.hash_fatura) ja.add(r.hash_fatura);
      if (!r.vence_em) {
        semVencimento.add(r.hash);
        if (r.hash_fatura) semVencimento.add(r.hash_fatura);
      }
    }
  }

  let candidatas = [];
  const datas = importaveis.filter((i) => !i.parcela).map((i) => i.data.getTime());
  if (datas.length) {
    const { data, error } = await db
      .from("compras")
      .select("id,valor,recebido_em,cartao,estabelecimento")
      .eq("origem", "notificacao")
      .eq("confirmado_fatura", false)
      .neq("tipo", "teste")
      .gte("recebido_em", new Date(Math.min(...datas) - 2 * DIA).toISOString())
      .lte("recebido_em", new Date(Math.max(...datas) + 2 * DIA).toISOString());
    if (error) throw error;
    candidatas = data;
  }

  const existentes = await buscarParcelas(importaveis);
  const usados = new Set();

  for (const it of fatura.itens) {
    if (!IMPORTAVEIS.includes(it.tipo)) {
      it.acao = "ignorar";
    } else if (it.grupo) {
      conciliarParcela(it, existentes, usados, ja.has(it.hash));
    } else if (ja.has(it.hash)) {
      it.acao = "existe";
    } else {
      it.par = melhorPar(it, candidatas, fatura.cartao);
      if (it.par) candidatas.splice(candidatas.indexOf(it.par), 1);
      it.acao = it.par ? "confirmar" : "inserir";
    }
    it.semVencimento =
      semVencimento.has(it.hash) || previstasSemVencimento(it).length > 0;
    if (it.acao === "existe" && it.semVencimento) it.acao = "vencimento";
  }
  sugerirVencimento(fatura);
  return fatura;
}

// ---------------------------------------------------------------------------
// Tela
// ---------------------------------------------------------------------------

const MARCAVEIS = ["inserir", "confirmar", "confirmar_prevista", "so_futuras", "vencimento"];

function descreverAcao(it) {
  const futuras = it.futuras?.length
    ? ` + ${it.futuras.length} prevista(s) até ` +
      dataCurta.format(it.futuras[it.futuras.length - 1].quando)
    : "";
  const nDeT = it.parcelaNum ? ` ${it.parcelaNum}/${it.parcelasTotal}` : "";
  const falta = it.pedeContagem && !it.parcelasTotal
    ? ". Informe o total para prever as próximas"
    : "";
  switch (it.acao) {
    case "inserir":
      return (it.parcela ? `nova (parcela${nDeT})` : "nova") + futuras + falta;
    case "confirmar":
      return `já veio por notificação em ${dataCurta.format(new Date(it.par.recebido_em))}`;
    case "confirmar_prevista":
      return `confirma a parcela${nDeT} que estava prevista` + futuras;
    case "so_futuras":
      return "já importada" + futuras + falta;
    case "existe":
      return "já importada antes";
    case "vencimento":
      return "já importada, sem vencimento: grava o vencimento";
    default:
      return {
        saldo_anterior: "saldo anterior (ignorado)",
        pagamento_fatura: "pagamento da fatura (ignorado)",
        parcelamento_fatura: "parcelamento de fatura antiga (ignorado)",
      }[it.tipo] || "ignorado";
  }
}

function celula(texto, classe) {
  const td = document.createElement("td");
  td.textContent = texto;
  if (classe) td.className = classe;
  return td;
}

function campoNumero(rotulo, valor) {
  const campo = document.createElement("input");
  campo.type = "number";
  campo.min = "1";
  campo.max = "99";
  campo.inputMode = "numeric";
  campo.className = "campo-parcela";
  campo.setAttribute("aria-label", rotulo);
  if (valor) campo.value = valor;
  return campo;
}

// Situação de uma parcela sem "n/total": texto + "parcela [n] de [total]".
function celulaContagem(it) {
  const td = celula("", "detalhe");
  const texto = document.createElement("span");
  texto.textContent = descreverAcao(it);
  const linha = document.createElement("span");
  linha.className = "contagem";
  const n = campoNumero("Número desta parcela", it.parcelaEstimada);
  const total = campoNumero("Total de parcelas", "");
  linha.append("parcela ", n, " de ", total);
  const atualizar = () => {
    definirContagem(it, Number(n.value), Number(total.value));
    texto.textContent = descreverAcao(it);
    atualizarBotao();
  };
  n.oninput = atualizar;
  total.oninput = atualizar;
  td.append(texto, linha);
  return td;
}

function mostrarPrevia(fatura, texto) {
  analise = fatura;
  $("faturaTexto").textContent = texto;
  $("faturaPrevia").classList.remove("oculto");

  const resumo = $("faturaResumo");
  const csv = fatura.formato === "csv";
  const partes = csv
    ? [
        fatura.vencimentoNoNome
          ? `CSV do Nubank, vencimento em ${dataCurta.format(fatura.extrato)}`
          : "CSV do Nubank",
        `${fatura.itens.length} linhas lidas`,
      ]
    : [
        `Extrato de ${dataCurta.format(fatura.extrato)}`,
        fatura.cartao ? `cartão final ${fatura.cartao}` : "cartão não identificado",
        `${fatura.itens.length} linhas lidas`,
      ];
  const nPrevistas = fatura.itens.reduce((s, i) => s + (i.futuras?.length || 0), 0);
  let conferencia;
  if (csv) {
    // O CSV não traz o total, mas também não passa por OCR: não há leitura a conferir.
    conferencia = "✅ Valores lidos direto do arquivo, sem OCR.";
    if (nPrevistas) {
      conferencia += ` Serão criadas ${nPrevistas} parcela(s) prevista(s) ` +
        "para os próximos meses.";
    }
    resumo.className = "ok";
  } else if (fatura.total == null) {
    conferencia = "⚠️ Não achei o total da fatura para conferir a leitura.";
    resumo.className = "aviso";
  } else if (Math.abs(fatura.total - fatura.soma) < 0.005) {
    conferencia = `✅ A soma das linhas (${moeda.format(fatura.soma)}) ` +
      "bate com o total da fatura.";
    resumo.className = "ok";
  } else {
    conferencia = `⚠️ A soma das linhas (${moeda.format(fatura.soma)}) não bate ` +
      `com o total da fatura (${moeda.format(fatura.total)}). ` +
      "Confira os valores antes de importar.";
    resumo.className = "aviso";
  }
  if (!csv && nPrevistas) {
    conferencia += `\nSerão criadas ${nPrevistas} parcela(s) prevista(s) para os próximos meses.`;
  }
  const corrigidos = fatura.itens.filter((i) => i.valorCorrigido).length;
  if (corrigidos) {
    conferencia += `\n${corrigidos} valor(es) vieram sem a vírgula na leitura e foram ` +
      "corrigidos (marcados com “confira”).";
  }
  const semContagem = fatura.itens.filter((i) => i.pedeContagem).length;
  if (semContagem) {
    conferencia += `\n${semContagem} parcela(s) vieram sem o número: preencha ` +
      "“parcela X de Y” para prever as próximas. Nos meses seguintes isso é automático.";
  }
  resumo.textContent = partes.join(", ") + ".\n" + conferencia;
  mostrarVencimento(fatura);

  const corpo = $("faturaLinhas");
  corpo.replaceChildren();
  fatura.itens.forEach((it, i) => {
    const tr = document.createElement("tr");
    const tdMarca = document.createElement("td");
    if (MARCAVEIS.includes(it.acao)) {
      const caixa = document.createElement("input");
      caixa.type = "checkbox";
      caixa.checked = true;
      caixa.dataset.indice = i;
      caixa.onchange = atualizarBotao;
      tdMarca.append(caixa);
    }
    tr.append(
      tdMarca,
      celula(dataCurta.format(it.data)),
      celula(it.historico),
      celula(moeda.format(it.valor) + (it.valorCorrigido ? " (confira)" : ""), "valor"),
      it.pedeContagem ? celulaContagem(it) : celula(descreverAcao(it), "detalhe"),
    );
    if (it.acao === "existe" || it.acao === "ignorar") tr.className = "apagado";
    corpo.append(tr);
  });
  atualizarBotao();
}

function lerDataCampo(valor) {
  const m = valor.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
}

function mostrarVencimento(fatura) {
  const campo = $("faturaVencimento");
  campo.value = fatura.vencimento ? isoData(fatura.vencimento) : "";
  const dica = () => {
    $("faturaVencimentoDica").textContent = !analise.vencimento
      ? "Sem o vencimento, no modo “por pagamento” estas compras contam na data em que foram feitas."
      : fatura.vencimentoNoNome && campo.value === isoData(fatura.extrato)
        ? "Lido do nome do arquivo."
        : fatura.vencimentoSugerido
          ? "Sugerido pelo vencimento da última fatura deste cartão: confira."
          : "O dia fica salvo para sugerir nas próximas faturas deste cartão.";
  };
  campo.oninput = () => {
    analise.vencimento = lerDataCampo(campo.value);
    analise.vencimentoSugerido = false;
    dica();
    atualizarBotao();
  };
  dica();
}

function selecionados() {
  const comVencimento = !!analise.vencimento;
  return [...document.querySelectorAll("#faturaLinhas input[type=checkbox]:checked")]
    .map((c) => analise.itens[Number(c.dataset.indice)])
    // "Já importada" só vale marcar se houver parcelas futuras a criar
    // ou vencimento a gravar.
    .filter((it) => {
      const gravaVencimento = it.semVencimento && comVencimento;
      if (it.acao === "vencimento") return gravaVencimento;
      if (it.acao === "so_futuras") return it.futuras.length || gravaVencimento;
      return true;
    });
}

function atualizarBotao() {
  const n = selecionados().length;
  $("faturaImportar").disabled = n === 0;
  $("faturaImportar").textContent = n ? `Importar ${n} lançamento(s)` : "Nada a importar";
}

async function importar() {
  const itens = selecionados();
  const novos = itens.filter((i) => i.acao === "inserir");
  const confirmar = itens.filter((i) => i.acao === "confirmar");
  const confirmarPrevistas = itens.filter((i) => i.acao === "confirmar_prevista");
  const titulo = `Fatura ${dataCurta.format(analise.extrato)}`;
  const venc = analise.vencimento;
  const venceEm = venc ? meioDia(venc) : null;
  // Só grava vence_em quando há vencimento: não apaga um que já exista.
  const comVencimento = (campos, valor = venceEm) =>
    valor ? { ...campos, vence_em: valor } : campos;
  const camposParcela = (it, num) =>
    it.grupo
      ? {
          parcela_num: num,
          parcelas_total: it.parcelasTotal,
          grupo_parcela: it.grupo,
        }
      : {};

  $("faturaImportar").disabled = true;
  status("Gravando...");
  try {
    const linhas = novos.map((it) => ({
      hash: it.hash,
      valor: Math.abs(it.valor),
      estabelecimento: it.historico,
      cartao: analise.cartao,
      tipo: it.tipo,
      titulo,
      texto_original: it.linha,
      app: "fatura",
      origem: "fatura",
      recebido_em: meioDia(it.quando),
      data_compra: isoData(it.data),
      parcela: it.parcela,
      confirmado_fatura: true,
      prevista: false,
      vence_em: venceEm,
      ...camposParcela(it, it.parcelaNum),
    }));

    // Parcelas futuras: entram já no mês em que vão cair, marcadas como
    // previstas até a fatura daquele mês confirmar.
    let nPrevistas = 0;
    for (const it of itens) {
      for (const f of it.futuras || []) {
        nPrevistas++;
        linhas.push({
          hash: await sha256(
            ["prevista", it.grupo, f.k, isoData(f.quando).slice(0, 7)].join("|"),
          ),
          valor: Math.abs(it.valor),
          estabelecimento: `${it.nomeBase} - Parcela ${f.k}/${it.parcelasTotal}`,
          cartao: analise.cartao,
          tipo: "compra",
          titulo,
          texto_original: `Prevista a partir da parcela ${it.parcelaNum}: ${it.linha}`,
          app: "fatura",
          origem: "fatura",
          recebido_em: meioDia(f.quando),
          parcela: true,
          confirmado_fatura: false,
          prevista: true,
          vence_em: venc ? vencimentoDaParcela(venc, it, f.k) : null,
          ...camposParcela(it, f.k),
        });
      }
    }

    if (linhas.length) {
      const { error } = await db
        .from("compras")
        .upsert(linhas, {
          onConflict: "user_id,hash",
          ignoreDuplicates: true,
          // Coluna ausente numa linha do lote usa o default do banco, não NULL.
          defaultToNull: false,
        });
      if (error) throw error;
    }
    for (const it of confirmarPrevistas) {
      const { error } = await db
        .from("compras")
        .update(comVencimento({
          prevista: false,
          confirmado_fatura: true,
          hash_fatura: it.hash,
          valor: Math.abs(it.valor),
          estabelecimento: it.historico,
          texto_original: it.linha,
          recebido_em: meioDia(it.quando),
          data_compra: isoData(it.data),
          titulo,
        }))
        .eq("id", it.prevista.id);
      if (error) throw error;
    }
    for (const it of confirmar) {
      const { error } = await db
        .from("compras")
        .update(comVencimento({
          confirmado_fatura: true,
          hash_fatura: it.hash,
          data_compra: isoData(it.data),
          estabelecimento: it.historico,
        }))
        .eq("id", it.par.id);
      if (error) throw error;
    }

    // Importados antes de existir o vencimento: completa agora.
    let nVencimentos = 0;
    if (venc) {
      const hashes = itens.filter((i) => i.semVencimento).map((i) => i.hash);
      if (hashes.length) {
        const lista = hashes.join(",");
        const { data, error } = await db
          .from("compras")
          .update({ vence_em: venceEm })
          .or(`hash.in.(${lista}),hash_fatura.in.(${lista})`)
          .is("vence_em", null)
          .select("id");
        if (error) throw error;
        nVencimentos += data.length;
      }
      for (const it of itens) {
        for (const r of previstasSemVencimento(it)) {
          const { error } = await db
            .from("compras")
            .update({ vence_em: vencimentoDaParcela(venc, it, r.parcela_num) })
            .eq("id", r.id);
          if (error) throw error;
          nVencimentos++;
        }
      }
      localStorage.setItem(chaveVencimento(analise), String(venc.getDate()));
    }

    const partes = [`${novos.length} novo(s)`];
    if (nVencimentos) partes.push(`${nVencimentos} com o vencimento gravado`);
    if (confirmar.length) partes.push(`${confirmar.length} notificação(ões) confirmada(s)`);
    if (confirmarPrevistas.length) {
      partes.push(`${confirmarPrevistas.length} parcela(s) prevista(s) confirmada(s)`);
    }
    if (nPrevistas) partes.push(`${nPrevistas} parcela(s) futura(s) prevista(s)`);
    status(`Pronto: ${partes.join(", ")}.`);
    $("faturaPrevia").classList.add("oculto");
    analise = null;
    carregar();
  } catch (e) {
    status("Erro ao gravar: " + (e.message || e));
    $("faturaImportar").disabled = false;
  }
}

$("faturaArquivo").addEventListener("change", async (e) => {
  const arquivo = e.target.files[0];
  if (!arquivo) return;
  $("faturaPrevia").classList.add("oculto");
  try {
    const { formato, texto } = await lerArquivo(arquivo);
    status("Conferindo com o que já está no banco...");
    const fatura = await analisar(
      formato === "csv" ? interpretarCsv(texto, arquivo.name) : interpretarFatura(texto),
    );
    mostrarPrevia(fatura, texto);
    status(fatura.itens.length ? "" : "Não encontrei lançamentos no arquivo.");
  } catch (erro) {
    console.error(erro);
    status("Não consegui ler o arquivo: " + (erro.message || erro));
    progresso(null);
  } finally {
    e.target.value = "";
  }
});

$("faturaImportar").addEventListener("click", importar);
