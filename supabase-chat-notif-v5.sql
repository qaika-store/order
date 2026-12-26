-- ============================================================
-- QAIKA v5: CHAT WEB PEMBELI <-> ADMIN + NOTIF CHAT/ORDER
-- Jalankan SETELAH SQL v1-v4, di Supabase SQL Editor project Qaika
-- (qaika-storee) (SQL Editor -> New query -> paste semua -> Run).
-- Aman dijalankan ulang: tidak menghapus data lama.
--
-- Cara kerja:
-- - Pembeli chat langsung di web (tanpa akun). HP pembeli
--   menyimpan kunci rahasia acak; database hanya menyimpan
--   hash-nya. Pembeli hanya bisa membaca thread miliknya
--   lewat fungsi RPC di bawah, tidak bisa mengintip chat
--   pembeli lain dan tidak bisa menyamar jadi admin.
-- - Admin membaca & membalas dari panel admin (login admin).
-- - Checkout Chat Web: kartu order masuk ke chat admin dan
--   rekapan order, lalu Edge Function notify-order mengirim
--   push Firebase ke HP admin (chat biasa juga memicu push).
-- - Setelah SQL ini: deploy ulang Edge Function notify-order
--   versi terbaru (menu Setup database di panel admin).
-- ============================================================

create extension if not exists pgcrypto;

-- ---------- TABEL CHAT ----------
create table if not exists public.chat_threads (
  id uuid primary key default gen_random_uuid(),
  buyer_key_hash text not null unique,   -- hash kunci rahasia HP pembeli
  buyer_name text,
  buyer_phone text,
  unread_admin int not null default 0 check (unread_admin >= 0),
  unread_buyer int not null default 0 check (unread_buyer >= 0),
  last_message_at timestamptz not null default now(),
  last_preview text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.chat_messages (
  id uuid primary key default gen_random_uuid(),
  thread_id uuid not null references public.chat_threads(id) on delete cascade,
  sender text not null check (sender in ('buyer','admin','order')),
  body text not null default '',
  order_code text,
  order_payload jsonb,                   -- kartu order: items, total, dll
  notified_at timestamptz,               -- penanda push sudah dikirim
  read_by_admin_at timestamptz,
  read_by_buyer_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists chat_threads_last_idx
  on public.chat_threads (last_message_at desc);
create index if not exists chat_messages_thread_idx
  on public.chat_messages (thread_id, created_at);
-- satu kartu order per kode order, tidak bisa dobel/spam
create unique index if not exists chat_messages_order_code_uidx
  on public.chat_messages (order_code)
  where sender = 'order' and order_code is not null;

-- ---------- RLS: tabel langsung hanya admin ----------
alter table public.chat_threads  enable row level security;
alter table public.chat_messages enable row level security;

drop policy if exists "chat_threads_admin" on public.chat_threads;
create policy "chat_threads_admin" on public.chat_threads
  for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

drop policy if exists "chat_messages_admin" on public.chat_messages;
create policy "chat_messages_admin" on public.chat_messages
  for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

revoke all on public.chat_threads, public.chat_messages from anon;
grant select, insert, update, delete
  on public.chat_threads, public.chat_messages to authenticated;

-- ---------- HELPER INTERNAL (tidak bisa dipanggil publik) ----------
create or replace function public.chat_thread_for(
  p_buyer_key text, p_name text, p_phone text)
returns public.chat_threads
language plpgsql
security definer
set search_path = public
as $$
declare
  v_hash text;
  v_row public.chat_threads%rowtype;
begin
  if length(coalesce(p_buyer_key,'')) < 24 then
    raise exception 'Kunci chat tidak valid. Muat ulang webnya ya, kak.';
  end if;
  v_hash := md5(p_buyer_key);
  insert into public.chat_threads (buyer_key_hash, buyer_name, buyer_phone)
  values (v_hash,
          nullif(left(trim(coalesce(p_name,'')), 80), ''),
          nullif(left(regexp_replace(coalesce(p_phone,''), '[^0-9+]', '', 'g'), 20), ''))
  on conflict (buyer_key_hash) do update
    set buyer_name  = coalesce(excluded.buyer_name, public.chat_threads.buyer_name),
        buyer_phone = coalesce(excluded.buyer_phone, public.chat_threads.buyer_phone),
        updated_at  = now()
  returning * into v_row;
  return v_row;
end;
$$;
revoke execute on function public.chat_thread_for(text, text, text)
  from public, anon, authenticated;

-- ---------- RPC PEMBELI ----------
-- Mulai / lanjutkan chat dari HP ini
drop function if exists public.chat_start(text, text, text);
create or replace function public.chat_start(
  p_buyer_key text, p_name text, p_phone text)
returns table (thread_id uuid, buyer_name text, unread_buyer int)
language plpgsql
security definer
set search_path = public
as $$
declare v_row public.chat_threads%rowtype;
begin
  v_row := public.chat_thread_for(p_buyer_key, p_name, p_phone);
  return query select v_row.id, v_row.buyer_name, v_row.unread_buyer;
end;
$$;

-- Pembeli kirim pesan teks
drop function if exists public.chat_send_buyer(text, text, text, text);
create or replace function public.chat_send_buyer(
  p_buyer_key text, p_body text, p_name text, p_phone text)
returns table (id uuid, created_at timestamptz)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_thread public.chat_threads%rowtype;
  v_body text := left(trim(coalesce(p_body,'')), 2000);
  v_id uuid;
  v_at timestamptz;
begin
  if v_body = '' then raise exception 'Pesannya kosong, kak.'; end if;
  v_thread := public.chat_thread_for(p_buyer_key, p_name, p_phone);
  if (select count(*) from public.chat_messages m
      where m.thread_id = v_thread.id and m.sender = 'buyer'
        and m.created_at > now() - interval '1 minute') >= 10 then
    raise exception 'Kirimnya terlalu cepat, kak. Tunggu sebentar ya.';
  end if;
  insert into public.chat_messages (thread_id, sender, body)
  values (v_thread.id, 'buyer', v_body)
  returning chat_messages.id, chat_messages.created_at into v_id, v_at;
  update public.chat_threads t
     set unread_admin = t.unread_admin + 1,
         last_message_at = v_at,
         last_preview = left(v_body, 120),
         updated_at = now()
   where t.id = v_thread.id;
  return query select v_id, v_at;
end;
$$;

-- Pembeli baca thread miliknya (sekalian tandai balasan admin terbaca)
drop function if exists public.chat_list_buyer(text, int);
create or replace function public.chat_list_buyer(
  p_buyer_key text, p_limit int)
returns table (id uuid, sender text, body text, order_code text,
               order_payload jsonb, created_at timestamptz)
language plpgsql
security definer
set search_path = public
as $$
declare v_thread public.chat_threads%rowtype;
begin
  if length(coalesce(p_buyer_key,'')) < 24 then
    raise exception 'Kunci chat tidak valid.';
  end if;
  select * into v_thread from public.chat_threads t
   where t.buyer_key_hash = md5(p_buyer_key);
  if not found then return; end if;
  update public.chat_messages m
     set read_by_buyer_at = now()
   where m.thread_id = v_thread.id and m.sender = 'admin'
     and m.read_by_buyer_at is null;
  update public.chat_threads t set unread_buyer = 0, updated_at = now()
   where t.id = v_thread.id and t.unread_buyer > 0;
  return query
    select x.id, x.sender, x.body, x.order_code, x.order_payload, x.created_at
    from (
      select m.* from public.chat_messages m
       where m.thread_id = v_thread.id
       order by m.created_at desc
       limit greatest(1, least(coalesce(p_limit, 200), 300))
    ) x
    order by x.created_at asc;
end;
$$;

-- Badge belum dibaca pembeli (tanpa membuat thread baru)
drop function if exists public.chat_unread_buyer(text);
create or replace function public.chat_unread_buyer(p_buyer_key text)
returns int
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(
    (select t.unread_buyer from public.chat_threads t
      where t.buyer_key_hash = md5(coalesce(p_buyer_key,''))), 0);
$$;

-- Checkout Chat Web: kartu order dari order yang benar-benar
-- tersimpan di rekapan (maks 1 hari, status Belum bayar).
-- Isi kartu diambil dari tabel orders, bukan dari kiriman web,
-- jadi total/item tidak bisa dipalsukan lewat chat.
drop function if exists public.chat_send_order(text, text, text, text);
create or replace function public.chat_send_order(
  p_buyer_key text, p_order_code text, p_name text, p_phone text)
returns table (id uuid, created_at timestamptz, already boolean)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_thread public.chat_threads%rowtype;
  v_order public.orders%rowtype;
  v_id uuid;
  v_at timestamptz;
  v_body text;
begin
  select * into v_order from public.orders o
   where o.code = upper(trim(coalesce(p_order_code,'')));
  if not found then
    raise exception 'Ordernya belum tersimpan di rekapan, kak. Coba checkout lagi.';
  end if;
  if v_order.created_at < now() - interval '1 day' then
    raise exception 'Order ini sudah lama, kak. Buat order baru ya.';
  end if;
  v_thread := public.chat_thread_for(p_buyer_key,
    coalesce(p_name, v_order.buyer_name), p_phone);
  v_body := 'Checkout Chat Web ' || v_order.code
            || ' — total Rp' || to_char(v_order.total, 'FM999G999G999')
            || ', belum bayar.';
  insert into public.chat_messages
    (thread_id, sender, body, order_code, order_payload)
  values (v_thread.id, 'order', v_body, v_order.code,
          jsonb_build_object(
            'code', v_order.code,
            'buyer_name', v_order.buyer_name,
            'note', v_order.note,
            'items', v_order.items,
            'total', v_order.total,
            'status', v_order.status))
  on conflict (order_code) where sender = 'order' and order_code is not null
  do nothing
  returning chat_messages.id, chat_messages.created_at into v_id, v_at;
  if v_id is null then
    select m.id, m.created_at into v_id, v_at
      from public.chat_messages m
     where m.sender = 'order' and m.order_code = v_order.code;
    return query select v_id, v_at, true;
    return;
  end if;
  update public.chat_threads t
     set unread_admin = t.unread_admin + 1,
         last_message_at = v_at,
         last_preview = left(v_body, 120),
         updated_at = now()
   where t.id = v_thread.id;
  return query select v_id, v_at, false;
end;
$$;

-- ---------- RPC ADMIN ----------
-- Admin balas chat pembeli
drop function if exists public.chat_send_admin(uuid, text);
create or replace function public.chat_send_admin(
  p_thread_id uuid, p_body text)
returns table (id uuid, created_at timestamptz)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_body text := left(trim(coalesce(p_body,'')), 2000);
  v_id uuid;
  v_at timestamptz;
begin
  if not public.is_admin() then
    raise exception 'Hanya admin toko yang bisa membalas chat.';
  end if;
  if v_body = '' then raise exception 'Pesannya kosong.'; end if;
  if not exists (select 1 from public.chat_threads t where t.id = p_thread_id) then
    raise exception 'Thread chat tidak ditemukan.';
  end if;
  insert into public.chat_messages (thread_id, sender, body, read_by_admin_at)
  values (p_thread_id, 'admin', v_body, now())
  returning chat_messages.id, chat_messages.created_at into v_id, v_at;
  update public.chat_threads t
     set unread_buyer = t.unread_buyer + 1,
         last_message_at = v_at,
         last_preview = left(v_body, 120),
         updated_at = now()
   where t.id = p_thread_id;
  return query select v_id, v_at;
end;
$$;

-- Admin membuka thread: tandai terbaca
drop function if exists public.chat_mark_read_admin(uuid);
create or replace function public.chat_mark_read_admin(p_thread_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_admin() then
    raise exception 'Hanya admin toko.';
  end if;
  update public.chat_messages m
     set read_by_admin_at = now()
   where m.thread_id = p_thread_id and m.sender in ('buyer','order')
     and m.read_by_admin_at is null;
  update public.chat_threads t
     set unread_admin = 0, updated_at = now()
   where t.id = p_thread_id;
end;
$$;

-- ---------- IZIN RPC ----------
revoke execute on function public.chat_start(text, text, text) from public;
revoke execute on function public.chat_send_buyer(text, text, text, text) from public;
revoke execute on function public.chat_list_buyer(text, int) from public;
revoke execute on function public.chat_unread_buyer(text) from public;
revoke execute on function public.chat_send_order(text, text, text, text) from public;
revoke execute on function public.chat_send_admin(uuid, text) from public, anon;
revoke execute on function public.chat_mark_read_admin(uuid) from public, anon;

grant execute on function public.chat_start(text, text, text)
  to anon, authenticated;
grant execute on function public.chat_send_buyer(text, text, text, text)
  to anon, authenticated;
grant execute on function public.chat_list_buyer(text, int)
  to anon, authenticated;
grant execute on function public.chat_unread_buyer(text)
  to anon, authenticated;
grant execute on function public.chat_send_order(text, text, text, text)
  to anon, authenticated;
grant execute on function public.chat_send_admin(uuid, text)
  to authenticated;
grant execute on function public.chat_mark_read_admin(uuid)
  to authenticated;

notify pgrst, 'reload schema';

-- ---------- KEAMANAN TOKEN PUSH: hanya admin toko ----------
-- SQL v4 sempat mengizinkan akun login mana pun menyimpan token
-- HP-nya sendiri. Itu ditutup di sini: notif order/chat berisi
-- nama pembeli & isi chat, jadi token hanya boleh milik akun
-- yang terdaftar di tabel admins. Pastikan akun admin sudah
-- dimasukkan ke public.admins (langkah setup SQL v1).
create table if not exists public.admin_push_tokens (
  id uuid primary key default gen_random_uuid(),
  token text not null unique,
  owner_id uuid,
  admin_email text,
  user_agent text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.admin_push_tokens
  add column if not exists owner_id uuid;
alter table public.admin_push_tokens enable row level security;
drop policy if exists "push_tokens_admin" on public.admin_push_tokens;
drop policy if exists "push_tokens_select_own_or_admin" on public.admin_push_tokens;
drop policy if exists "push_tokens_insert_own_or_admin" on public.admin_push_tokens;
drop policy if exists "push_tokens_update_own_or_admin" on public.admin_push_tokens;
drop policy if exists "push_tokens_delete_own_or_admin" on public.admin_push_tokens;
drop policy if exists "push_tokens_admin_only" on public.admin_push_tokens;
create policy "push_tokens_admin_only" on public.admin_push_tokens
  for all to authenticated
  using (public.is_admin()) with check (public.is_admin());
revoke all on public.admin_push_tokens from anon;
grant select, insert, update, delete
  on public.admin_push_tokens to authenticated;

drop function if exists public.save_my_push_token(text, text);
create or replace function public.save_my_push_token(
  p_token text, p_user_agent text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then
    raise exception 'Login dulu ya, baru izinkan notif order.';
  end if;
  if not public.is_admin() then
    raise exception 'Akun ini belum terdaftar sebagai admin toko. Masukkan dulu ke tabel admins lewat SQL setup, lalu login lagi.';
  end if;
  if length(coalesce(p_token,'')) < 20 then
    raise exception 'Token notif tidak valid.';
  end if;
  insert into public.admin_push_tokens
    (token, owner_id, admin_email, user_agent, updated_at)
  values (p_token, auth.uid(),
          (select email from auth.users where id = auth.uid()),
          left(coalesce(p_user_agent,''), 300), now())
  on conflict (token) do update
    set owner_id = excluded.owner_id,
        admin_email = excluded.admin_email,
        user_agent = excluded.user_agent,
        updated_at = now();
end;
$$;

drop function if exists public.delete_my_push_token(text);
create or replace function public.delete_my_push_token(p_token text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then return; end if;
  delete from public.admin_push_tokens t
   where t.token = p_token
     and (t.owner_id = auth.uid() or public.is_admin());
end;
$$;

revoke execute on function public.save_my_push_token(text, text)
  from public, anon;
revoke execute on function public.delete_my_push_token(text)
  from public, anon;
grant execute on function public.save_my_push_token(text, text)
  to authenticated;
grant execute on function public.delete_my_push_token(text)
  to authenticated;

notify pgrst, 'reload schema';

-- ============================================================
-- SELESAI SQL v5. Lanjut:
-- 1. Deploy ulang Edge Function notify-order versi terbaru
--    (panel admin -> Setup database -> Copy kode Edge Function,
--    paste di Supabase Edge Functions, Verify JWT mati, Deploy).
-- 2. Upload zip GitHub rata root (index.html +
--    firebase-messaging-sw.js) ke repo qaika-store/order.
-- 3. HP admin: login -> Promo & notif -> Izinkan notif ->
--    Tes push asli. Lalu tes chat + checkout Chat Web dari
--    HP/browser lain.
-- ============================================================
