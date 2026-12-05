import { createClient } from "npm:@supabase/supabase-js@2.76.1";

const env = Deno.env;
const endpoint = env.get("SUPABASE_URL")!;
const anonymousKey = env.get("SUPABASE_ANON_KEY")!;
const auth = { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false };
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

Deno.serve(async (request) => {
  const reply = (data: unknown, status = 200) => Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
  if (request.method !== "POST") return reply({}, 405);
  const authorization = request.headers.get("authorization");
  if (!authorization || !/^Bearer [\w.-]{30,8192}$/.test(authorization)) return reply({}, 401);
  const client = createClient(endpoint, anonymousKey, { auth, global: { headers: { Authorization: authorization } } });
  const jwt = authorization.slice(7);
  const { data: identity } = await client.auth.getUser(jwt);
  if (!identity.user || identity.user.is_anonymous || !identity.user.email_confirmed_at) return reply({}, 401);
  let context;
  try {
    const stream = request.body?.getReader();
    const chunks = [];
    let size = 0;
    if (!stream) return reply({}, 400);
    try {
      for (;;) {
        const part = await stream.read();
        if (part.done) break;
        size += part.value.length;
        if (size > 1024) return reply({}, 413);
        chunks.push(part.value);
      }
    } finally { await stream.cancel().catch(() => {}); }
    context = JSON.parse(new TextDecoder().decode(new Uint8Array(chunks.flatMap((chunk) => Array.from(chunk)))));
    if (!context || ![context.room, context.call, context.device].every((id) => typeof id === "string" && uuid.test(id))) return reply({}, 400);
  } catch { return reply({}, 400); }
  const access = await client.rpc("fhub_comms", { op: "media", args: { room: context.room, call: context.call, device: context.device } });
  if (access.error) return reply({}, 403);
  const secret = env.get("FHUB_COMMS_TURN_SECRET");
  const urls = (env.get("FHUB_COMMS_TURN_URLS") || "").split(",").map((url) => url.trim()).filter((url) =>
    /^turns?:[a-z0-9.[\]:-]+(?:\?transport=(?:udp|tcp))?$/i.test(url)).slice(0, 4);
  if (!secret || secret.length < 24 || !urls.length) return reply({ iceServers: [] });
  const username = `${Math.floor(Date.now() / 1000) + 3600}:${identity.user.id}`;
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(username)));
  return reply({ iceServers: [{ urls, username, credential: btoa(String.fromCharCode(...digest)) }] });
});
