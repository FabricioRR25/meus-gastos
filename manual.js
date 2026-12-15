// Gastos lançados à mão: avulsos ou empréstimos (parcelas mensais que não
// aparecem em notificação nem em fatura). As parcelas do empréstimo ficam
// agendadas e passam a contar no total quando a data chega.

const { db, carregar, moeda } = window.gastos;
const $ = (id) => document.getElementById(id);
const mesAno = new Intl.DateTimeFormat("pt-BR", { month: "short", year: "numeric" });

let editando = null;

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------

// "350", "350,5", "1.234,56", "4.000" (quatro mil) ou "1234.56".
function lerValor(texto) {
  const t = String(texto).replace(/\s|R\$/gi, "");
  if (!t) return null;
  if (!/^\d[\d.,]*$/.test(t)) return NaN;
  const milharComPonto = /^\d{1,3}(\.\d{3})+$/.test(t);
  const v = t.includes(",") || milharComPonto
    ? Number(t.replace(/\./g, "").replace(",", "."))
    : Number(t);
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : NaN;
}

function formatarValor(v) {
  return v.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function somarMeses(data, meses) {
  const alvo = new Date(data.getFullYear(), data.getMonth() + meses, 1);
  const ultimo = new Date(alvo.getFullYear(), alvo.getMonth() + 1, 0).getDate();
  return new Date(alvo.getFullYear(), alvo.getMonth(), Math.min(data.getDate(), ultimo));
}

function isoData(d) {
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const dia = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${m}-${dia}`;
}

function lerData(iso) {
  const [a, m, d] = iso.split("-").map(Number);
  return a && m && d ? new Date(a, m - 1, d) : null;
}

const meioDia = (d) =>
  new Date(d.getFullYear(), d.getMonth(), d.getDate(), 12).toISOString();

function fimDeHoje() {
  const h = new Date();
  return new Date(h.getFullYear(), h.getMonth(), h.getDate() + 1);
}

// ---------------------------------------------------------------------------
// Formulário
// ---------------------------------------------------------------------------

const ehEmprestimo = () =>
  editando ? editando.tipo === "emprestimo" : $("tipoEmprestimo").checked;

function ler() {
  return {
    descricao: $("gastoDescricao").value.trim(),
    valor: lerValor($("gastoValor").value),
    data: lerData($("gastoData").value),
    atual: Number($("gastoParcelaAtual").value),
    total: Number($("gastoParcelas").value),
    recebido: lerValor($("gastoRecebido").value),
  };
}

// Primeiro problema encontrado, ou "" se dá para salvar.
function validar(f) {
  if (!f.descricao) return "Escreva uma descrição.";
  if (!f.valor || Number.isNaN(f.valor) || f.valor <= 0) return "Informe um valor maior que zero.";
  if (editando && ehEmprestimo()) return "";
  if (!f.data) return "Escolha a data.";
  if (!ehEmprestimo()) return "";
  if (!Number.isInteger(f.total) || f.total < 2) return "O empréstimo precisa de pelo menos 2 parcelas.";
  if (!Number.isInteger(f.atual) || f.atual < 1 || f.atual > f.total) {
    return `A parcela atual precisa estar entre 1 e ${f.total}.`;
  }
  if (Number.isNaN(f.recebido)) return "O valor recebido não é um número válido.";
  return "";
}

function descreverEmprestimo(f) {
  const custo = f.total * f.valor;
  let texto = `${f.total} parcelas de ${moeda.format(f.valor)}: custo total de ${moeda.format(custo)}.`;
  if (f.recebido) {
    const juros = custo - f.recebido;
    texto += ` Valor recebido ${moeda.format(f.recebido)}, juros de ${moeda.format(juros)}` +
      ` (${formatarValor((juros / f.recebido) * 100)}% a mais).`;
  }
  return texto;
}

function atualizarResumo() {
  const f = ler();
  const resumo = $("gastoResumo");
  if (!ehEmprestimo() || editando || validar(f)) {
    resumo.textContent = editando && ehEmprestimo()
      ? "A mudança vale para esta parcela e as seguintes."
      : "";
    return;
  }
  const restantes = f.total - f.atual + 1;
  const ultima = somarMeses(f.data, f.total - f.atual);
  resumo.textContent =
    `Serão lançadas ${restantes} parcela(s), de ${mesAno.format(f.data)} ` +
    `a ${mesAno.format(ultima)}. ` + descreverEmprestimo(f);
}

function mostrarCampos() {
  const emprestimo = ehEmprestimo();
  const novoEmprestimo = emprestimo && !editando;
  $("camposEmprestimo").hidden = !novoEmprestimo;
  $("campoData").hidden = !!editando && emprestimo;
  $("tipoGasto").hidden = !!editando;
  $("rotuloValor").textContent = emprestimo ? "Valor da parcela" : "Valor";
  $("rotuloData").textContent = emprestimo ? "Próximo vencimento" : "Data";
  for (const id of ["gastoParcelas", "gastoParcelaAtual"]) $(id).required = novoEmprestimo;
  atualizarResumo();
}

function abrir(r = null) {
  editando = r;
  $("formGasto").reset();
  $("gastoErro").textContent = "";
  $("tituloGasto").textContent = r
    ? r.tipo === "emprestimo" ? "Editar empréstimo" : "Editar gasto"
    : "Adicionar gasto";
  $("gastoSalvar").disabled = false;
  if (r) {
    $("gastoDescricao").value = r.estabelecimento || "";
    $("gastoValor").value = formatarValor(Math.abs(Number(r.valor)));
    $("gastoData").value = isoData(new Date(r.recebido_em));
  } else {
    $("gastoData").value = isoData(new Date());
  }
  mostrarCampos();
  $("janelaGasto").showModal();
  $("gastoDescricao").focus();
}

// ---------------------------------------------------------------------------
// Gravação
// ---------------------------------------------------------------------------

function linhaBase(f) {
  return {
    valor: f.valor,
    estabelecimento: f.descricao,
    cartao: null,
    app: "manual",
    origem: "manual",
    confirmado_fatura: false,
    prevista: false,
  };
}

function linhasEmprestimo(f) {
  const grupo = `manual|${crypto.randomUUID()}`;
  const observacao = descreverEmprestimo(f);
  const linhas = [];
  for (let k = f.atual; k <= f.total; k++) {
    linhas.push({
      ...linhaBase(f),
      hash: `${grupo}|${k}`,
      tipo: "emprestimo",
      titulo: "Empréstimo",
      texto_original: observacao,
      recebido_em: meioDia(somarMeses(f.data, k - f.atual)),
      data_compra: null,
      parcela: true,
      parcela_num: k,
      parcelas_total: f.total,
      grupo_parcela: grupo,
    });
  }
  return linhas;
}

function linhaAvulsa(f) {
  return {
    ...linhaBase(f),
    hash: `manual|${crypto.randomUUID()}`,
    tipo: "compra",
    titulo: "Lançado à mão",
    texto_original: null,
    recebido_em: meioDia(f.data),
    data_compra: isoData(f.data),
    parcela: false,
  };
}

async function salvar(e) {
  e.preventDefault();
  const f = ler();
  const problema = validar(f);
  $("gastoErro").textContent = problema;
  if (problema) return;

  $("gastoSalvar").disabled = true;
  try {
    let resposta;
    if (!editando) {
      const linhas = ehEmprestimo() ? linhasEmprestimo(f) : [linhaAvulsa(f)];
      resposta = await db.from("compras").insert(linhas);
    } else if (editando.tipo === "emprestimo") {
      resposta = await db
        .from("compras")
        .update({ estabelecimento: f.descricao, valor: f.valor })
        .eq("grupo_parcela", editando.grupo_parcela)
        .gte("recebido_em", editando.recebido_em);
    } else {
      resposta = await db
        .from("compras")
        .update({
          estabelecimento: f.descricao,
          valor: f.valor,
          recebido_em: meioDia(f.data),
          data_compra: isoData(f.data),
        })
        .eq("id", editando.id);
    }
    if (resposta.error) throw resposta.error;
    $("janelaGasto").close();
    carregar();
  } catch (erro) {
    $("gastoErro").textContent = "Não foi possível salvar: " + (erro.message || erro);
    $("gastoSalvar").disabled = false;
  }
}

// Apaga as parcelas que ainda não venceram (quitação antecipada).
async function quitar(r) {
  const corte = fimDeHoje().toISOString();
  const { data, error } = await db
    .from("compras")
    .select("id,recebido_em")
    .eq("grupo_parcela", r.grupo_parcela)
    .gte("recebido_em", corte)
    .order("recebido_em");
  if (error) {
    alert("Não foi possível consultar as parcelas: " + error.message);
    return;
  }
  if (!data.length) {
    alert("Este empréstimo não tem parcelas futuras para apagar.");
    return;
  }
  const de = mesAno.format(new Date(data[0].recebido_em));
  const ate = mesAno.format(new Date(data[data.length - 1].recebido_em));
  const periodo = data.length === 1 ? `em ${de}` : `de ${de} a ${ate}`;
  const nome = r.estabelecimento || "o empréstimo";
  if (!confirm(`Quitar ${nome}? Apaga ${data.length} parcela(s) que ainda não venceram, ${periodo}.`)) {
    return;
  }
  const apagar = await db
    .from("compras")
    .delete()
    .eq("grupo_parcela", r.grupo_parcela)
    .gte("recebido_em", corte);
  if (apagar.error) {
    alert("Não foi possível quitar: " + apagar.error.message);
    return;
  }
  carregar();
}

// ---------------------------------------------------------------------------
// Eventos
// ---------------------------------------------------------------------------

$("abrirGasto").addEventListener("click", () => abrir());
$("fecharGasto").addEventListener("click", () => $("janelaGasto").close());
$("formGasto").addEventListener("submit", salvar);
$("formGasto").addEventListener("input", atualizarResumo);
for (const id of ["tipoAvulso", "tipoEmprestimo"]) {
  $(id).addEventListener("change", mostrarCampos);
}

window.gastos.editarGasto = abrir;
window.gastos.quitarEmprestimo = quitar;
