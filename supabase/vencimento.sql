-- Mês do pagamento: rode uma vez no Supabase (SQL Editor).
--
-- vence_em: vencimento da fatura em que o lançamento foi cobrado. Fica
--   vazio para o que não passa por fatura (Pix, gasto à mão, empréstimo)
--   e para compras de cartão que ainda não apareceram numa fatura importada.
-- pago_em: calculado pelo banco; é o vencimento quando existe e, sem ele,
--   a própria data do lançamento. O painel agrupa por ele no modo
--   "por pagamento".
--
-- As duas colunas usam o mesmo tipo de recebido_em: misturar timestamp e
-- timestamptz numa coluna calculada é recusado pelo Postgres.

do $$
declare
  tipo text;
begin
  select format_type(a.atttypid, a.atttypmod) into tipo
  from pg_attribute a
  where a.attrelid = 'public.compras'::regclass
    and a.attname = 'recebido_em'
    and not a.attisdropped;

  execute format(
    'alter table public.compras add column if not exists vence_em %s', tipo);
  execute format(
    'alter table public.compras add column if not exists pago_em %s '
    'generated always as (coalesce(vence_em, recebido_em)) stored', tipo);
end $$;

create index if not exists compras_pago_em_idx
  on public.compras (user_id, pago_em);
