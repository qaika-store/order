// Qaika Store — Supabase Edge Function: notify-order
// Tugas: order checkout / chat web pembeli masuk -> kirim push
// Firebase (FCM) ke semua HP admin yang tokennya ada di tabel
// admin_push_tokens. Butuh SQL v5 (chat) sudah di-Run.
//
// Cara pasang (sekali saja):
// 1. Supabase dashboard -> Edge Functions -> Deploy a new function
//    -> Via editor -> nama fungsi: notify-order
// 2. Hapus isi bawaan, paste SELURUH kode ini.
// 3. Matikan "Verify JWT" (checkout pembeli memakai publishable key
//    yang bukan JWT; keamanan dijaga di dalam kode ini).
// 4. Deploy.
// 5. Secret: Edge Functions -> Secrets -> Add secret
//    nama: FIREBASE_SERVICE_ACCOUNT
//    isi : seluruh isi file JSON dari Firebase Console ->
//          Project settings -> Service accounts ->
//          Generate new private key.
//    File JSON itu RAHASIA: jangan kirim ke chat, jangan upload GitHub.
//    SUPABASE_URL dan SUPABASE_SERVICE_ROLE_KEY sudah disediakan
//    otomatis oleh Supabase, tidak perlu diisi sendiri.

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const FIREBASE_SA_RAW = Deno.env.get("FIREBASE_SERVICE_ACCOUNT") ?? "";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });
}

function sbHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    apikey: SERVICE_KEY,
    Authorization: "Bearer " + SERVICE_KEY,
    "Content-Type": "application/json",
    ...extra,
  };
}

// ---------- OAuth2 Google dari service account (JWT RS256) ----------
function b64url(bytes: Uint8Array): string {
  let s = "";
  bytes.forEach((b) => (s += String.fromCharCode(b)));
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64urlText(text: string): string {
  return b64url(new TextEncoder().encode(text));
}

let cachedToken: { value: string; exp: number } | null = null;

async function googleAccessToken(sa: {
  client_email: string;
  private_key: string;
}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && cachedToken.exp > now + 60) return cachedToken.value;

  const header = b64urlText(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64urlText(JSON.stringify({
    iss: sa.client_email,
    scope: "https://www.googleapis.com/auth/firebase.messaging",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  }));
  const unsigned = header + "." + claims;

  const pem = sa.private_key
    .replace("-----BEGIN PRIVATE KEY-----", "")
    .replace("-----END PRIVATE KEY-----", "")
    .replace(/\s/g, "");
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey(
    "pkcs8",
    der.buffer as ArrayBuffer,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(unsigned),
  );
  const jwt = unsigned + "." + b64url(new Uint8Array(sig));

  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: jwt,
    }),
  });
  const data = await r.json().catch(() => null);
  if (!r.ok || !data?.access_token) {
    throw new Error(
      "Gagal ambil token Google: " + JSON.stringify(data).slice(0, 200),
    );
  }
  cachedToken = { value: data.access_token, exp: now + (data.expires_in ?? 3600) };
  return cachedToken.value;
}

// ---------- kirim ke semua token admin ----------
async function sendToAdmins(
  title: string,
  body: string,
  code: string,
  link: string,
  type = "order",
  thread = "",
): Promise<{ sent: number; failed: number; tokens: number }> {
  if (!FIREBASE_SA_RAW) {
    throw new Error(
      "Secret FIREBASE_SERVICE_ACCOUNT belum diisi di Supabase Edge Functions > Secrets.",
    );
  }
  let sa: { project_id: string; client_email: string; private_key: string };
  try {
    sa = JSON.parse(FIREBASE_SA_RAW);
  } catch {
    throw new Error(
      "Secret FIREBASE_SERVICE_ACCOUNT bukan JSON utuh. Paste seluruh isi file JSON service account Firebase.",
    );
  }

  // Hanya token milik admin toko terverifikasi (tabel admins)
  // yang menerima push: isi notif memuat nama pembeli & chat.
  const aRes = await fetch(
    SUPABASE_URL + "/rest/v1/admins?select=id,email",
    { headers: sbHeaders() },
  );
  const adminRows = await aRes.json().catch(() => []);
  const adminIds = new Set<string>();
  const adminEmails = new Set<string>();
  if (Array.isArray(adminRows)) {
    for (const a of adminRows) {
      if (a.id) adminIds.add(String(a.id));
      if (a.email) adminEmails.add(String(a.email).trim().toLowerCase());
    }
  }
  const tRes = await fetch(
    SUPABASE_URL +
      "/rest/v1/admin_push_tokens?select=token,owner_id,admin_email",
    { headers: sbHeaders() },
  );
  const rows = await tRes.json().catch(() => []);
  if (!tRes.ok) {
    throw new Error(
      "Gagal baca tabel admin_push_tokens (SQL v5 sudah di-Run?): " +
        JSON.stringify(rows).slice(0, 200),
    );
  }
  const tokens: string[] = (Array.isArray(rows) ? rows : [])
    .filter((r: { owner_id?: string; admin_email?: string }) =>
      (r.owner_id && adminIds.has(String(r.owner_id))) ||
      (r.admin_email &&
        adminEmails.has(String(r.admin_email).trim().toLowerCase()))
    )
    .map((r: { token: string }) => r.token)
    .filter(Boolean);
  if (!tokens.length) return { sent: 0, failed: 0, tokens: 0 };

  // badge angka = order belum bayar + chat pembeli belum dibaca admin
  let badge = 1;
  try {
    const cRes = await fetch(
      SUPABASE_URL +
        "/rest/v1/orders?select=code&status=eq.Belum%20bayar",
      { method: "HEAD", headers: sbHeaders({ Prefer: "count=exact" }) },
    );
    const range = cRes.headers.get("content-range") ?? "";
    const total = parseInt(range.split("/")[1] ?? "", 10);
    let unreadChat = 0;
    try {
      const uRes = await fetch(
        SUPABASE_URL +
          "/rest/v1/chat_threads?select=unread_admin&unread_admin=gt.0",
        { headers: sbHeaders() },
      );
      const uRows = await uRes.json().catch(() => []);
      if (uRes.ok && Array.isArray(uRows)) {
        unreadChat = uRows.reduce(
          (n: number, r: { unread_admin: number }) =>
            n + (Number(r.unread_admin) || 0),
          0,
        );
      }
    } catch { /* SQL v5 belum jalan: badge dari order saja */ }
    const sum = (Number.isNaN(total) ? 0 : total) + unreadChat;
    if (sum > 0) badge = sum;
  } catch { /* badge tetap 1 */ }

  const accessToken = await googleAccessToken(sa);
  const fcmUrl = "https://fcm.googleapis.com/v1/projects/" +
    sa.project_id + "/messages:send";

  let sent = 0;
  let failed = 0;
  for (const token of tokens) {
    // data-only: service worker yang menampilkan notifikasi,
    // popup dalam web membaca data yang sama. Tidak dobel.
    const msg = {
      message: {
        token,
        data: {
          title,
          body,
          code,
          type,
          thread,
          url: link,
          badge: String(badge),
        },
        webpush: {
          headers: { Urgency: "high", TTL: "86400" },
        },
      },
    };
    const r = await fetch(fcmUrl, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + accessToken,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(msg),
    });
    if (r.ok) {
      sent++;
    } else {
      failed++;
      const errText = await r.text().catch(() => "");
      // token mati (app dihapus / izin dicabut): bersihkan dari tabel
      if (
        r.status === 404 || errText.includes("UNREGISTERED") ||
        errText.includes("registration-token-not-registered") ||
        errText.includes("invalid-registration-token")
      ) {
        await fetch(
          SUPABASE_URL + "/rest/v1/admin_push_tokens?token=eq." +
            encodeURIComponent(token),
          { method: "DELETE", headers: sbHeaders() },
        ).catch(() => {});
      }
    }
  }
  return { sent, failed, tokens: tokens.length };
}

function rp(n: number): string {
  return "Rp" + Number(n || 0).toLocaleString("id-ID");
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "POST saja" }, 405);

  let payload: { code?: string; test?: boolean; type?: string; message_id?: string } = {};
  try {
    payload = await req.json();
  } catch { /* body kosong */ }

  // Link tujuan notif DIKUNCI di server, tidak pernah dari client:
  // pemanggil anonim tidak bisa menyelipkan URL lain ke HP admin.
  const link = "https://qaika-store.github.io/order/?admin=1";

  try {
    // ----- tes push: wajib login admin -----
    if (payload.test) {
      const auth = req.headers.get("Authorization") ?? "";
      const uRes = await fetch(SUPABASE_URL + "/auth/v1/user", {
        headers: { apikey: SERVICE_KEY, Authorization: auth },
      });
      const user = await uRes.json().catch(() => null);
      if (!uRes.ok || !user?.id) {
        return json({ error: "Tes push wajib login admin." }, 401);
      }
      const aRes = await fetch(
        SUPABASE_URL + "/rest/v1/admins?select=id&id=eq." + user.id,
        { headers: sbHeaders() },
      );
      const admins = await aRes.json().catch(() => []);
      if (!Array.isArray(admins) || !admins.length) {
        return json({
          error:
            "Akun ini belum terdaftar sebagai admin toko di tabel admins. Jalankan SQL v5, pastikan akun admin masuk tabel admins, lalu Tes push lagi.",
        }, 403);
      }
      const out = await sendToAdmins(
        "Tes notif order Qaika",
        "Push Firebase jalan. Order masuk nanti bunyi seperti ini + badge angka.",
        "TES",
        link,
      );
      return json({ ok: true, ...out });
    }

    // ----- chat web pembeli / kartu checkout Chat Web -----
    if (payload.type === "chat" || payload.message_id) {
      const mid = String(payload.message_id ?? "").trim();
      if (!/^[0-9a-f-]{36}$/i.test(mid)) {
        return json({ error: "ID pesan chat tidak valid" }, 400);
      }
      const mRes = await fetch(
        SUPABASE_URL + "/rest/v1/chat_messages?select=*&id=eq." +
          encodeURIComponent(mid),
        { headers: sbHeaders() },
      );
      const msgs = await mRes.json().catch(() => []);
      if (!mRes.ok || !Array.isArray(msgs) || !msgs.length) {
        return json({
          error: "Pesan chat tidak ditemukan (SQL v5 sudah di-Run?)",
        }, 404);
      }
      const msg = msgs[0];
      if (msg.sender !== "buyer" && msg.sender !== "order") {
        return json({ ok: true, skipped: "bukan pesan pembeli" });
      }
      const ageMs = Date.now() - new Date(msg.created_at).getTime();
      if (ageMs > 15 * 60 * 1000) {
        return json({ ok: true, skipped: "pesan lama" });
      }
      // klaim sekali-notif per pesan, push tidak dobel
      const claim = await fetch(
        SUPABASE_URL + "/rest/v1/chat_messages?id=eq." +
          encodeURIComponent(mid) + "&notified_at=is.null",
        {
          method: "PATCH",
          headers: sbHeaders({ Prefer: "return=representation" }),
          body: JSON.stringify({ notified_at: new Date().toISOString() }),
        },
      );
      const claimed = await claim.json().catch(() => []);
      if (!claim.ok || !Array.isArray(claimed) || !claimed.length) {
        return json({ ok: true, skipped: "sudah dinotifkan" });
      }
      let buyerName = "Pembeli";
      try {
        const tRes = await fetch(
          SUPABASE_URL + "/rest/v1/chat_threads?select=buyer_name&id=eq." +
            encodeURIComponent(msg.thread_id),
          { headers: sbHeaders() },
        );
        const threads = await tRes.json().catch(() => []);
        if (Array.isArray(threads) && threads[0]?.buyer_name) {
          buyerName = String(threads[0].buyer_name).slice(0, 60);
        }
      } catch { /* nama tetap Pembeli */ }
      const isOrder = msg.sender === "order";
      const preview = String(msg.body ?? "").replace(/\s+/g, " ").slice(0, 140);
      const out = await sendToAdmins(
        isOrder ? "Checkout Chat Web masuk" : "Chat baru dari pembeli",
        buyerName + ": " + preview +
          (isOrder ? " Tap buat buka chat admin." : " Tap buat balas."),
        isOrder ? String(msg.order_code ?? "CHAT") : "CHAT",
        link + "&chat=" + encodeURIComponent(msg.thread_id),
        "chat",
        String(msg.thread_id),
      );
      return json({ ok: true, ...out });
    }

    // ----- order masuk dari checkout pembeli -----
    const code = String(payload.code ?? "").trim().toUpperCase();
    if (!code) return json({ error: "Kode order kosong" }, 400);

    const oRes = await fetch(
      SUPABASE_URL + "/rest/v1/orders?select=*&code=eq." +
        encodeURIComponent(code),
      { headers: sbHeaders() },
    );
    const orders = await oRes.json().catch(() => []);
    if (!oRes.ok || !Array.isArray(orders) || !orders.length) {
      return json({ error: "Order tidak ditemukan" }, 404);
    }
    const order = orders[0];

    // hanya order yang baru masuk (maks 15 menit) yang boleh memicu push
    const ageMs = Date.now() - new Date(order.created_at).getTime();
    if (ageMs > 15 * 60 * 1000) {
      return json({ ok: true, skipped: "order lama" });
    }
    if (order.status !== "Belum bayar") {
      return json({ ok: true, skipped: "status bukan Belum bayar" });
    }

    // klaim sekali-notif: yang berhasil update notified_at yang mengirim
    const claim = await fetch(
      SUPABASE_URL + "/rest/v1/orders?code=eq." + encodeURIComponent(code) +
        "&notified_at=is.null",
      {
        method: "PATCH",
        headers: sbHeaders({ Prefer: "return=representation" }),
        body: JSON.stringify({ notified_at: new Date().toISOString() }),
      },
    );
    const claimed = await claim.json().catch(() => []);
    if (!claim.ok || !Array.isArray(claimed) || !claimed.length) {
      return json({ ok: true, skipped: "sudah dinotifkan" });
    }

    const items = (Array.isArray(order.items) ? order.items : [])
      .map((it: { product: string; label: string; qty: number }) =>
        it.product + " " + it.label + (it.qty > 1 ? " x" + it.qty : "")
      )
      .join(", ");
    const body = code + " — " + (order.buyer_name || "Tanpa nama") +
      (items ? " • " + items : "") + " • " + rp(order.total) +
      ", belum bayar. Tap buat buka rekapan.";

    const out = await sendToAdmins("Order baru masuk", body, code, link);
    return json({ ok: true, ...out });
  } catch (e) {
    return json({ error: String(e instanceof Error ? e.message : e) }, 500);
  }
});
