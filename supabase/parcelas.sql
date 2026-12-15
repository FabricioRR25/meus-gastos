-- Parcelas previstas: rode uma vez no Supabase (SQL Editor) antes de
-- importar faturas com compras parceladas.
--
-- parcela_num / parcelas_total: "3 de 10".
-- grupo_parcela: liga as parcelas da mesma compra entre faturas
--   (cartão | nome da loja normalizado | total de parcelas).
-- prevista: true enquanto a parcela não aparecer numa fatura importada.

alter table public.compras
  add column if not exists parcela_num smallint,
  add column if not exists parcelas_total smallint,
  add column if not exists grupo_parcela text,
  add column if not exists prevista boolean not null default false;

create index if not exists compras_grupo_parcela_idx
  on public.compras (user_id, grupo_parcela)
  where grupo_parcela is not null;
