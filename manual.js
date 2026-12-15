// Gastos lançados à mão: avulsos, compras no cartão (à vista ou parceladas,
// que não vieram na fatura importada) ou empréstimos (parcelas mensais que
// não aparecem em notificação nem em fatura). As parcelas futuras ficam
// previstas e passam a contar no total quando a data chega.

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

// "avulso", "cartao" ou "emprestimo". Uma compra no cartão é a lançada à
// mão que tem o vencimento da fatura.
function tipoDe(r) {
  if (r.tipo === "emprestimo") return "emprestimo";
  return r.vence_em ? "cartao" : "avulso";
}

function tipoSelecionado() {
  if (editando) return tipoDe(editando);
  if ($("tipoEmprestimo").checked) return "emprestimo";
  return $("tipoCartao").checked ? "cartao" : "avulso";
}

const ehEmprestimo = () => tipoSelecionado() === "emprestimo";
const ehCartao = () => tipoSelecionado() === "cartao";
// Na edição, empréstimo e compra parcelada mudam a parcela e as seguintes.
const editaGrupo = () => !!editando && !!editando.grupo_parcela;

function ler() {
  return {
    descricao: $("gastoDescricao").value.trim(),
    valor: lerValor($("gastoValor").value),
    data: lerData($("gastoData").value),
    vencimento: lerData($("gastoVencimento").value),
    atual: Number($("gastoParcelaAtual").value),
    total: Number($("gastoParcelas").value),
    recebido: lerValor($("gastoRecebido").value),
  };
}

// Primeiro problema encontrado, ou "" se dá para salvar.
function validar(f) {
  if (!f.descricao) return "Escreva uma descrição.";
  if (!f.valor || Number.isNaN(f.valor) || f.valor <= 0) return "Informe um valor maior que zero.";
  if (editaGrupo() && !ehCartao()) return "";
  if (!f.data) return "Escolha a data.";
  if (ehCartao()) {
    if (!f.vencimento) return "Informe o vencimento da fatura.";
    // Ano errado no campo de data é o engano mais comum (2026 no lugar de 2027).
    if (f.vencimento < f.data) {
      return "O vencimento está antes da data da compra: confira o ano.";
    }
    const doisMesesAtras = somarMeses(new Date(), -2);
    if (!editando && f.vencimento < doisMesesAtras) {
      return "O vencimento está mais de 2 meses no passado: confira o ano.";
    }
  }
  if (editaGrupo()) return "";
  if (editando || tipoSelecionado() === "avulso") return "";
  const minimo = ehEmprestimo() ? 2 : 1;
  if (!Number.isInteger(f.total) || f.total < minimo) {
    return ehEmprestimo()
      ? "O empréstimo precisa de pelo menos 2 parcelas."
      : "Informe o total de parcelas (1 para compra à vista).";
  }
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

const dataCurta = new Intl.DateTimeFormat("pt-BR");

function descreverCartao(f) {
  const n = f.total - f.atual + 1;
  if (f.total === 1) return `Compra à vista, na fatura que vence em ${dataCurta.format(f.vencimento)}.`;
  const ultima = somarMeses(f.vencimento, f.total - f.atual);
  return `Serão lançadas ${n} parcela(s) de ${moeda.format(f.valor)} (${f.atual}/${f.total} ` +
    `a ${f.total}/${f.total}), nas faturas de ${mesAno.format(f.vencimento)} a ` +
    `${mesAno.format(ultima)}: ${moeda.format(n * f.valor)} ao todo.`;
}

function atualizarResumo() {
  const f = ler();
  const resumo = $("gastoResumo");
  if (editaGrupo()) {
    resumo.textContent = ehCartao()
      ? "A mudança vale para esta parcela e as seguintes: cada uma vence uma fatura depois da anterior."
      : "A mudança vale para esta parcela e as seguintes.";
    return;
  }
  if (editando || tipoSelecionado() === "avulso" || validar(f)) {
    resumo.textContent = "";
    return;
  }
  if (ehCartao()) {
    resumo.textContent = descreverCartao(f);
    return;
  }
  const restantes = f.total - f.atual + 1;
  const ultima = somarMeses(f.data, f.total - f.atual);
  resumo.textContent =
    `Serão lançadas ${restantes} parcela(s), de ${mesAno.format(f.data)} ` +
    `a ${mesAno.format(ultima)}. ` + descreverEmprestimo(f);
}

function mostrarCampos() {
  const tipo = tipoSelecionado();
  const novo = !editando;
  const parcelas = novo && tipo !== "avulso";
  $("camposParcelas").hidden = !parcelas;
  $("campoRecebido").hidden = !(novo && tipo === "emprestimo");
  // Na edição de compra parcelada, o vencimento desta parcela puxa as seguintes.
  $("campoVencimento").hidden = tipo !== "cartao";
  $("campoData").hidden = editaGrupo();
  $("tipoGasto").hidden = !!editando;
  $("rotuloValor").textContent = tipo === "avulso" ? "Valor" : "Valor da parcela";
  $("rotuloData").textContent = {
    avulso: "Data",
    cartao: "Data da compra",
    emprestimo: "Próximo vencimento",
  }[tipo];
  $("gastoParcelas").min = tipo === "emprestimo" ? "2" : "1";
  for (const id of ["gastoParcelas", "gastoParcelaAtual"]) $(id).required = parcelas;
  $("gastoVencimento").required = tipo === "cartao";
  atualizarResumo();
}

function abrir(r = null) {
  editando = r;
  $("formGasto").reset();
  $("gastoErro").textContent = "";
  $("tituloGasto").textContent = r
    ? { emprestimo: "Editar empréstimo", cartao: "Editar compra no cartão", avulso: "Editar gasto" }[tipoDe(r)]
    : "Adicionar gasto";
  $("gastoSalvar").disabled = false;
  if (r) {
    $("gastoDescricao").value = r.estabelecimento || "";
    $("gastoValor").value = formatarValor(Math.abs(Number(r.valor)));
    $("gastoData").value = r.data_compra || isoData(new Date(r.recebido_em));
    if (r.vence_em) $("gastoVencimento").value = isoData(new Date(r.vence_em));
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

// Compra no cartão: a parcela k cai no mês k-1 depois da compra e vence
// k - atual faturas depois da informada. As futuras ficam previstas.
function linhasCartao(f) {
  const grupo = f.total > 1 ? `manual|${crypto.randomUUID()}` : null;
  const linhas = [];
  for (let k = f.atual; k <= f.total; k++) {
    linhas.push({
      ...linhaBase(f),
      hash: grupo ? `${grupo}|${k}` : `manual|${crypto.randomUUID()}`,
      tipo: "compra",
      titulo: "Cartão (lançado à mão)",
      // A coluna não aceita NULL; vazio some do detalhe do lançamento.
      texto_original: "",
      recebido_em: meioDia(somarMeses(f.data, k - 1)),
      data_compra: isoData(f.data),
      vence_em: meioDia(somarMeses(f.vencimento, k - f.atual)),
      parcela: !!grupo,
      prevista: k > f.atual,
      ...(grupo ? { parcela_num: k, parcelas_total: f.total, grupo_parcela: grupo } : {}),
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
    texto_original: "",
    recebido_em: meioDia(f.data),
    data_compra: isoData(f.data),
    parcela: false,
  };
}

// Compra parcelada no cartão: a parcela editada vence em `venc` e cada uma
// das seguintes, uma fatura depois. As anteriores ficam como estão.
async function moverVencimentos(venc) {
  const { data, error } = await db
    .from("compras")
    .select("id,parcela_num")
    .eq("grupo_parcela", editando.grupo_parcela)
    .gte("parcela_num", editando.parcela_num);
  if (error) return { error };
  for (const r of data) {
    const resposta = await db
      .from("compras")
      .update({ vence_em: meioDia(somarMeses(venc, r.parcela_num - editando.parcela_num)) })
      .eq("id", r.id);
    if (resposta.error) return resposta;
  }
  return { error: null };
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
      const linhas = {
        emprestimo: linhasEmprestimo,
        cartao: linhasCartao,
        avulso: (x) => [linhaAvulsa(x)],
      }[tipoSelecionado()](f);
      resposta = await db.from("compras").insert(linhas, { defaultToNull: false });
    } else if (editaGrupo()) {
      resposta = await db
        .from("compras")
        .update({ estabelecimento: f.descricao, valor: f.valor })
        .eq("grupo_parcela", editando.grupo_parcela)
        .gte("recebido_em", editando.recebido_em);
      if (!resposta.error && ehCartao()) resposta = await moverVencimentos(f.vencimento);
    } else {
      resposta = await db
        .from("compras")
        .update({
          estabelecimento: f.descricao,
          valor: f.valor,
          recebido_em: meioDia(f.data),
          data_compra: isoData(f.data),
          ...(ehCartao() ? { vence_em: meioDia(f.vencimento) } : {}),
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

// Apaga todas as parcelas de uma compra no cartão lançada à mão.
async function apagarCompra(r) {
  const nome = r.estabelecimento || "esta compra";
  const n = r.parcelas_total ? ` (${r.parcelas_total} parcelas)` : "";
  if (!confirm(`Apagar ${nome}${n}? Apaga todas as parcelas lançadas desta compra.`)) return;
  const { error } = await db.from("compras").delete().eq("grupo_parcela", r.grupo_parcela);
  if (error) {
    alert("Não foi possível apagar: " + error.message);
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
for (const id of ["tipoAvulso", "tipoCartao", "tipoEmprestimo"]) {
  $(id).addEventListener("change", mostrarCampos);
}

window.gastos.editarGasto = abrir;
window.gastos.quitarEmprestimo = quitar;
window.gastos.apagarCompra = apagarCompra;
