-- Tirar TRUNCATE (e TRIGGER e REFERENCES) aos papeis das apps em items e
-- activity_log. NAO APLICADA (supabase/pending): aplicar so com aprovacao.
--
-- Porque: sao os grants por omissao do Supabase. Nenhuma app precisa deles
-- (o PostgREST e o GraphQL nunca fazem TRUNCATE nem criam triggers ou
-- chaves estrangeiras), e o TRUNCATE ignora a RLS: com SQL direto, um
-- utilizador apagaria as linhas de toda a gente. Hoje nao ha caminho pela
-- API, mas nao ha razao para o grant existir.
--
-- Fica: select, insert, update, delete (a RLS limita ao proprio). A
-- service_role (edge functions) e o postgres nao mudam.
--
-- Reverter:
--   grant truncate, trigger, references on public.items, public.activity_log
--     to anon, authenticated;

revoke truncate, trigger, references on public.items, public.activity_log from anon, authenticated;
