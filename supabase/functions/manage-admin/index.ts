// manage-admin v1 - painel do app (protegido por PIN): chaves de API e revisão de categorias.
// A chave completa NUNCA volta para o navegador; a lista mostra só o final dela.
// deno-lint-ignore-file no-explicit-any
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { CORS, jres, checkPin } from "./pin.ts";
import { testProviderKey, canTestProvider, providerName, PALETTE, norm } from "./keys.ts";
import { InputError, readBody, organizationAction } from "./organization.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const sb = createClient(SUPABASE_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const MAX_KEYS = 30; // por provedor
const LIBRARY_ACTIONS = new Set(["organization_get", "organization_save", "category_create", "review_move", "review_move_batch", "review_accept", "review_keep"]);
const DEVICE_SESSION_SECONDS = 180 * 24 * 60 * 60;

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
async function sessionSignature(payload: string): Promise<string> {
  // Tokens are scoped to library organization and invalidated by PIN rotation.
  const { data, error } = await sb.from("app_secrets").select("value").eq("key", "delete_pin").maybeSingle();
  if (error || !data?.value) throw new Error("Não foi possível validar a sessão.");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload + ":" + data.value)));
  return base64url(bytes);
}
async function issueLibrarySession(): Promise<string> {
  const payload = base64url(new TextEncoder().encode(JSON.stringify({ scope: "library", exp: Math.floor(Date.now() / 1000) + DEVICE_SESSION_SECONDS, nonce: crypto.randomUUID() })));
  return payload + "." + await sessionSignature(payload);
}
async function validLibrarySession(token: string): Promise<boolean> {
  if (token.length > 1024 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) return false;
  try {
    const [payload, signature] = token.split(".");
    const info = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/")));
    if (info.scope !== "library" || !Number.isSafeInteger(info.exp) || info.exp <= Date.now() / 1000) return false;
    const expected = await sessionSignature(payload);
    if (expected.length !== signature.length) return false;
    let mismatch = 0;
    for (let i = 0; i < expected.length; i++) mismatch |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
    return mismatch === 0;
  } catch { return false; }
}

const mask = (k: string) => (k.length > 10 ? `${k.slice(0, 4)}.${k.slice(-4)}` : "••••");

function inputProvider(b: any): string | null {
  const provider = String(b.provider ?? "gemini").trim().toLowerCase();
  if (canTestProvider(provider)) return provider;
  if (provider !== "other") return null;
  const name = String(b.provider_name ?? "").trim().replace(/\s+/g, " ").toLowerCase();
  return /^[\p{L}\p{N}][\p{L}\p{N} ._+&()-]{0,59}$/u.test(name) ? "other:" + name : null;
}

async function listKeys() {
  const { data, error } = await sb.from("api_keys").select("id,provider,label,api_key,priority,enabled,status,exhausted_until,uses,last_used_at,last_error,last_error_at,created_at")
    .order("provider").order("priority").order("created_at");
  if (error) throw error;
  const now = Date.now();
  return (data ?? []).map((k: any) => ({
    id: k.id, provider: k.provider, provider_name: providerName(k.provider), can_test: canTestProvider(k.provider), label: k.label, masked: mask(k.api_key), priority: k.priority, enabled: k.enabled,
    status: k.status === "exhausted" && k.exhausted_until && new Date(k.exhausted_until).getTime() <= now ? "active" : k.status,
    exhausted_until: k.exhausted_until, uses: k.uses, last_used_at: k.last_used_at,
    last_error: k.last_error?.replaceAll(k.api_key, "[chave]"), last_error_at: k.last_error_at,
  }));
}

async function moveLink(id: string, categoryId: string | null) {
  const { error } = await sb.from("links").update({
    category_id: categoryId, category_locked: true, needs_review: false, pending_category: null, review_reason: null,
  }).eq("id", id);
  if (error) throw error;
}

async function ensureCategory(name: string): Promise<string> {
  const { data: cats } = await sb.from("categories").select("id,name");
  const found = (cats ?? []).find((c: any) => norm(c.name) === norm(name));
  if (found) return found.id;
  const color = PALETTE[(cats?.length ?? 0) % PALETTE.length];
  const { data, error } = await sb.from("categories").insert({ name: name.trim().slice(0, 60), color }).select("id").single();
  if (error) throw error;
  return data.id;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (req.method !== "POST") return new Response("method not allowed", { status: 405, headers: CORS });

  let action = "";
  try {
    const b = await readBody(req);
    action = String(b?.action ?? "");
    if (action === "library_authorize") {
      const denied = await checkPin(sb, req);
      if (denied) return denied;
      return jres({ ok: true, token: await issueLibrarySession() });
    }
    const isLibraryAction = LIBRARY_ACTIONS.has(action);
    const token = req.headers.get("x-library-token") ?? "";
    if (!(isLibraryAction && token && await validLibrarySession(token))) {
      if (isLibraryAction && !req.headers.get("x-pin")) return jres({ error: "Autorize este navegador uma vez para organizar a biblioteca.", code: "library_auth_required" }, 401);
      const denied = await checkPin(sb, req);
      if (denied) return denied;
    }
    switch (action) {
      case "organization_get":
      case "organization_save":
        return await organizationAction(sb, action, b);

      case "ping":
        return jres({ ok: true, version: "2026-12-12.2", features: ["review_move_batch", "category_create", "organization_save"] });

      // ---------- chaves ----------
      case "keys_list":
        return jres({ ok: true, keys: await listKeys() });

      case "keys_add": {
        const provider = inputProvider(b);
        if (!provider) return jres({ error: "Selecione um provedor ou informe seu nome." }, 400);
        const key = String(b.api_key ?? "").trim();
        const label = String(b.label ?? "").trim().slice(0, 40);
        const valid = provider === "gemini" ? /^[A-Za-z0-9_.\-]{20,300}$/.test(key) : /^[\x21-\x7E]{8,4096}$/.test(key);
        if (!valid) return jres({ error: "Formato de chave de API inválido." }, 400);
        const { count, error: countError } = await sb.from("api_keys").select("id", { count: "exact", head: true }).eq("provider", provider);
        if (countError) throw countError;
        if ((count ?? 0) >= MAX_KEYS) return jres({ error: `Limite de ${MAX_KEYS} chaves de ${providerName(provider)}.` }, 400);
        const t = await testProviderKey(provider, key);
        if (t && !t.ok && t.kind === "invalid") return jres({ error: `${providerName(provider)} recusou essa chave: ${t.detail}` }, 400);
        const { data: last, error: priorityError } = await sb.from("api_keys").select("priority").eq("provider", provider).order("priority", { ascending: false }).limit(1).maybeSingle();
        if (priorityError) throw priorityError;
        const row: Record<string, unknown> = {
          provider, api_key: key, label: label || `${providerName(provider)} ${(count ?? 0) + 1}`,
          priority: (last?.priority ?? 0) + 1,
        };
        if (t && !t.ok) {
          row.last_error = t.detail;
          row.last_error_at = new Date().toISOString();
          if (t.kind === "day" || t.kind === "minute") {
            row.status = "exhausted";
            row.exhausted_until = new Date(Date.now() + (t.kind === "day" ? 12 * 3600 : 120) * 1000).toISOString();
          }
        }
        const { error } = await sb.from("api_keys").insert(row);
        if (error) {
          if ((error as any).code === "23505") return jres({ error: "Essa chave já está cadastrada." }, 409);
          throw error;
        }
        return jres({ ok: true, test: t, keys: await listKeys() });
      }

      case "keys_test": {
        const { data: k, error: readError } = await sb.from("api_keys").select("id,api_key,provider").eq("id", b.id).maybeSingle();
        if (readError) throw readError;
        if (!k) return jres({ error: "Chave não encontrada." }, 404);
        const t = await testProviderKey(k.provider, k.api_key);
        if (!t) return jres({ error: "Este provedor ainda não tem validação automática." }, 400);
        const patch: Record<string, unknown> = t.ok
          ? { status: "active", exhausted_until: null, last_error: null, last_error_at: null }
          : t.kind === "invalid"
          ? { status: "invalid", last_error: t.detail, last_error_at: new Date().toISOString() }
          : t.kind === "day" || t.kind === "minute"
          ? { status: "exhausted", exhausted_until: new Date(Date.now() + (t.kind === "day" ? 12 * 3600 : 120) * 1000).toISOString(), last_error: t.detail, last_error_at: new Date().toISOString() }
          : { last_error: t.detail, last_error_at: new Date().toISOString() };
        const { error } = await sb.from("api_keys").update(patch).eq("id", k.id);
        if (error) throw error;
        return jres({ ok: true, test: t, keys: await listKeys() });
      }

      case "keys_toggle": {
        const { error } = await sb.from("api_keys").update({ enabled: !!b.enabled }).eq("id", b.id);
        if (error) throw error;
        return jres({ ok: true, keys: await listKeys() });
      }

      case "keys_first": {
        const { data: k, error: readError } = await sb.from("api_keys").select("id,provider").eq("id", b.id).maybeSingle();
        if (readError) throw readError;
        if (!k) return jres({ error: "Chave não encontrada." }, 404);
        const { data: first, error: priorityError } = await sb.from("api_keys").select("priority").eq("provider", k.provider).order("priority").limit(1).maybeSingle();
        if (priorityError) throw priorityError;
        const { error } = await sb.from("api_keys").update({ priority: (first?.priority ?? 1) - 1 }).eq("id", b.id);
        if (error) throw error;
        return jres({ ok: true, keys: await listKeys() });
      }

      case "keys_remove": {
        const { data: k, error: readError } = await sb.from("api_keys").select("id,provider").eq("id", b.id).maybeSingle();
        if (readError) throw readError;
        if (!k) return jres({ error: "Chave não encontrada." }, 404);
        if (k.provider === "gemini") {
          const { count, error: countError } = await sb.from("api_keys").select("id", { count: "exact", head: true }).eq("provider", "gemini");
          if (countError) throw countError;
          if ((count ?? 0) <= 1) return jres({ error: "Mantenha ao menos uma chave do Gemini para a análise completa dos vídeos." }, 400);
        }
        const { error } = await sb.from("api_keys").delete().eq("id", b.id);
        if (error) throw error;
        return jres({ ok: true, keys: await listKeys() });
      }

      // ---------- revisão de categorias ----------
      case "review_accept": {
        const { data: l } = await sb.from("links").select("id,pending_category").eq("id", b.id).maybeSingle();
        if (!l) return jres({ error: "Link não encontrado." }, 404);
        if (!l.pending_category) {
          await sb.from("links").update({ needs_review: false, review_reason: null, category_locked: true }).eq("id", l.id);
          return jres({ ok: true });
        }
        const catId = await ensureCategory(l.pending_category);
        await moveLink(l.id, catId);
        return jres({ ok: true, category_id: catId });
      }

      case "review_keep": {
        const { error } = await sb.from("links").update({ needs_review: false, pending_category: null, review_reason: null, category_locked: true }).eq("id", b.id);
        if (error) throw error;
        return jres({ ok: true });
      }

      case "review_move": {
        let catId = String(b.category_id ?? "");
        if (!catId && b.new_category) catId = await ensureCategory(String(b.new_category));
        if (!catId && b.clear_category !== true) return jres({ error: "Escolha a categoria." }, 400);
        await moveLink(String(b.id), b.clear_category === true ? null : catId);
        return jres({ ok: true, category_id: catId });
      }

      case "review_move_batch": {
        const ids = Array.isArray(b.ids) ? [...new Set(b.ids.filter((id: unknown) => typeof id === "string" && /^[0-9a-f-]{36}$/i.test(id)))] : [];
        if (ids.length !== (b.ids?.length ?? 0) || !ids.length || ids.length > 100) return jres({ error: "Selecione entre 1 e 100 links por operação." }, 400);
        const patch: Record<string, any> = {
          category_id: b.clear_category === true ? null : undefined,
          category_locked: typeof b.category_locked === "boolean" ? b.category_locked : true,
          needs_review: typeof b.needs_review === "boolean" ? b.needs_review : false,
          pending_category: typeof b.pending_category === "string" || b.pending_category === null ? b.pending_category : null,
          review_reason: typeof b.review_reason === "string" || b.review_reason === null ? b.review_reason : null,
        };
        if (b.clear_category !== true) {
        let catId = String(b.category_id ?? "");
        if (!catId && b.new_category) catId = await ensureCategory(String(b.new_category));
        if (!catId) return jres({ error: "Escolha a categoria." }, 400);
          const { data: category, error: categoryError } = await sb.from("categories").select("id").eq("id", catId).maybeSingle();
          if (categoryError) throw categoryError;
          if (!category) return jres({ error: "Categoria não encontrada." }, 404);
          patch.category_id = catId;
        }
        const { data: moved, error } = await sb.from("links").update(patch).in("id", ids).eq("status", "processed").select("id");
        if (error) throw error;
        return jres({ ok: true, category_id: patch.category_id, count: moved?.length ?? 0 });
      }

      case "category_create": {
        const name = String(b.name ?? "").trim().slice(0, 60), parentId = String(b.parent_id ?? "") || null;
        if (!name) return jres({ error: "Digite o nome da categoria." }, 400);
        if (parentId) {
          const { data: parent, error: parentError } = await sb.from("categories").select("id,parent_id").eq("id", parentId).maybeSingle();
          if (parentError) throw parentError;
          if (!parent) return jres({ error: "Categoria superior não encontrada." }, 404);
        }
        const { data: cats, error: listError } = await sb.from("categories").select("id,name,parent_id");
        if (listError) throw listError;
        if ((cats ?? []).some((c: any) => c.parent_id === parentId && norm(c.name) === norm(name))) return jres({ error: "Já existe uma categoria com esse nome neste nível." }, 409);
        const color = PALETTE[((cats ?? []).length) % PALETTE.length];
        const { data, error } = await sb.from("categories").insert({ name, color, parent_id: parentId }).select("id").single();
        if (error) throw error;
        return jres({ ok: true, id: data.id, parent_id: parentId });
      }

      case "recat_start": {
        const { data } = await sb.from("app_secrets").select("value").eq("key", "internal_key").maybeSingle();
        const r = await fetch(`${SUPABASE_URL}/functions/v1/video-worker?a=recategorize&limit=20&chain=10`, { method: "POST", headers: { "x-internal-key": data?.value ?? "" } });
        return jres({ ok: r.ok });
      }

      default:
        return jres({ error: "ação inválida" }, 400);
    }
  } catch (e) {
    if (e instanceof InputError) return jres({ error: e.message }, e.status);
    if (action.startsWith("keys_")) {
      console.error("manage-admin", action, "falha na operação de chaves");
      return jres({ error: "Não foi possível concluir a operação. Tente novamente." }, 500);
    }
    console.error("manage-admin", action, e);
    return jres({ error: String((e as any)?.message ?? e) }, 500);
  }
});

