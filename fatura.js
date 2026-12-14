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

async function lerArquivo(arquivo) {
  if (arquivo.type === "application/pdf" || /\.pdf$/i.test(arquivo.name)) {
    return lerPdf(arquivo);
  }
  const bitmap = await createImageBitmap(arquivo);
  return ocr([paraCanvas(bitmap, bitmap.width, bitmap.height)]);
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

function classificar(historico, valor) {
  const h = historico.toUpperCase();
  if (/SALDO\s+ANTERIOR/.test(h)) return "saldo_anterior";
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
      total = ultimoValor(linha);
      continue;
    }
    const data = lerData(linha);
    if (!data) continue;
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
    itens.push({
      linha,
      data: dataCompra,
      historico,
      valor,
      tipo,
      // Data muito anterior ao extrato numa fatura aberta = parcela.
      parcela: tipo === "compra" && extrato - dataCompra > 45 * DIA,
    });
  }

  const soma = Math.round(itens.reduce((s, i) => s + i.valor, 0) * 100) / 100;
  return { extrato, cartao, total, soma, itens };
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

async function analisar(texto) {
  const fatura = interpretarFatura(texto);
  await calcularHashes(fatura);

  const importaveis = fatura.itens.filter((i) => IMPORTAVEIS.includes(i.tipo));
  const ja = new Set();
  if (importaveis.length) {
    const lista = importaveis.map((i) => i.hash).join(",");
    const { data, error } = await db
      .from("compras")
      .select("hash,hash_fatura")
      .or(`hash.in.(${lista}),hash_fatura.in.(${lista})`);
    if (error) throw error;
    for (const r of data) {
      ja.add(r.hash);
      if (r.hash_fatura) ja.add(r.hash_fatura);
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

  for (const it of fatura.itens) {
    if (!IMPORTAVEIS.includes(it.tipo)) {
      it.acao = "ignorar";
    } else if (ja.has(it.hash)) {
      it.acao = "existe";
    } else {
      it.par = melhorPar(it, candidatas, fatura.cartao);
      if (it.par) candidatas.splice(candidatas.indexOf(it.par), 1);
      it.acao = it.par ? "confirmar" : "inserir";
    }
  }
  return fatura;
}

// ---------------------------------------------------------------------------
// Tela
// ---------------------------------------------------------------------------

function descreverAcao(it) {
  switch (it.acao) {
    case "inserir":
      return it.parcela ? "nova (parcela)" : "nova";
    case "confirmar":
      return `já veio por notificação em ${dataCurta.format(new Date(it.par.recebido_em))}`;
    case "existe":
      return "já importada antes";
    default:
      return {
        saldo_anterior: "saldo anterior (ignorado)",
        pagamento_fatura: "pagamento da fatura (ignorado)",
      }[it.tipo] || "ignorado";
  }
}

function celula(texto, classe) {
  const td = document.createElement("td");
  td.textContent = texto;
  if (classe) td.className = classe;
  return td;
}

function mostrarPrevia(fatura, texto) {
  analise = fatura;
  $("faturaTexto").textContent = texto;
  $("faturaPrevia").classList.remove("oculto");

  const resumo = $("faturaResumo");
  const partes = [
    `Extrato de ${dataCurta.format(fatura.extrato)}`,
    fatura.cartao ? `cartão final ${fatura.cartao}` : "cartão não identificado",
    `${fatura.itens.length} linhas lidas`,
  ];
  let conferencia;
  if (fatura.total == null) {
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
  resumo.textContent = partes.join(" · ") + "\n" + conferencia;

  const corpo = $("faturaLinhas");
  corpo.replaceChildren();
  fatura.itens.forEach((it, i) => {
    const tr = document.createElement("tr");
    const tdMarca = document.createElement("td");
    if (it.acao === "inserir" || it.acao === "confirmar") {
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
      celula(moeda.format(it.valor), "valor"),
      celula(descreverAcao(it), "detalhe"),
    );
    if (it.acao === "existe" || it.acao === "ignorar") tr.className = "apagado";
    corpo.append(tr);
  });
  atualizarBotao();
}

function selecionados() {
  return [...document.querySelectorAll("#faturaLinhas input:checked")]
    .map((c) => analise.itens[Number(c.dataset.indice)]);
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
  const titulo = `Fatura ${dataCurta.format(analise.extrato)}`;
  const meioDia = (d) =>
    new Date(d.getFullYear(), d.getMonth(), d.getDate(), 12).toISOString();

  $("faturaImportar").disabled = true;
  status("Gravando...");
  try {
    if (novos.length) {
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
        // Parcela antiga entra no mês do extrato, não no mês da compra.
        recebido_em: meioDia(it.parcela ? analise.extrato : it.data),
        data_compra: isoData(it.data),
        parcela: it.parcela,
        confirmado_fatura: true,
      }));
      const { error } = await db
        .from("compras")
        .upsert(linhas, { onConflict: "user_id,hash", ignoreDuplicates: true });
      if (error) throw error;
    }
    for (const it of confirmar) {
      const { error } = await db
        .from("compras")
        .update({
          confirmado_fatura: true,
          hash_fatura: it.hash,
          data_compra: isoData(it.data),
          estabelecimento: it.historico,
        })
        .eq("id", it.par.id);
      if (error) throw error;
    }
    status(
      `Pronto: ${novos.length} novo(s) e ${confirmar.length} ` +
        "notificação(ões) confirmada(s).",
    );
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
    const texto = await lerArquivo(arquivo);
    status("Conferindo com o que já está no banco...");
    const fatura = await analisar(texto);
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
