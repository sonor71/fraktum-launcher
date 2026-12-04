import { createClient } from "npm:@supabase/supabase-js@2.76.1";

const env = (key: string) => {
  const value = Deno.env.get(key);
  if (!value) throw new Error(`Missing configuration: ${key}`);
  return value;
};

const url = env("SUPABASE_URL");
const issuer = env("FHUB_LAUNCHER_AUTH_URL").replace(/\/$/, "");
// In the local stack SUPABASE_URL is an internal Docker alias.
const publicUrl = (Deno.env.get("FHUB_PUBLIC_URL") || url).replace(/\/$/, "");
if (issuer === publicUrl || issuer === url) throw new Error("FHub requires a separate Auth project");

const options = { auth: { persistSession: false, autoRefreshToken: false } };
const launcher = createClient(issuer, env("FHUB_LAUNCHER_AUTH_PUBLIC_KEY"), options);
const hub = createClient(url, env("SUPABASE_SERVICE_ROLE_KEY"), options);

function respond(status: number, result: object = {}) {
  return Response.json(result, { status, headers: { "Cache-Control": "no-store" } });
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return respond(405);
  const token = req.headers.get("Authorization")?.match(/^Bearer (\S+)$/i)?.[1];
  if (!token || token.length > 8192) return respond(401);

  try {
    const { data: { user }, error } = await launcher.auth.getUser(token);
    if (error || !user?.id || user.is_anonymous || !user.email_confirmed_at) return respond(401);

    const member = await hub.from("fhub_members").select("id").eq("id", user.id).eq("active", true).maybeSingle();
    if (member.error) return respond(503);
    if (!member.data) return respond(403);

    // Reserved email namespace. No inbox, password or user-provided address participates in the exchange.
    const email = `${user.id}@fhub.invalid`;
    let account = await hub.auth.admin.getUserById(user.id);
    if (account.error?.status === 404) {
      const attributes = { id: user.id, email, email_confirm: true, role: "authenticated" };
      await hub.auth.admin.createUser(attributes);
      account = await hub.auth.admin.getUserById(user.id);
    }
    if (account.error || account.data.user?.email !== email || account.data.user.role !== "authenticated") return respond(503);

    const link = await hub.auth.admin.generateLink({ type: "magiclink", email });
    if (link.error || link.data.user?.id !== user.id || !link.data.properties?.hashed_token) return respond(503);
    return respond(200, { token_hash: link.data.properties.hashed_token, id: user.id });
  } catch {
    return respond(503);
  }
});
