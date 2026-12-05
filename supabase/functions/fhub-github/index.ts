import { createClient } from "npm:@supabase/supabase-js@2.76.1";
import * as Y from "npm:yjs@13.6.27";
import { makeGitHubService } from "./service.mjs";

const url = Deno.env.get("SUPABASE_URL")!;
const anonymousKey = Deno.env.get("SUPABASE_ANON_KEY")!;
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const auth = { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false };

Deno.serve(makeGitHubService({
  Y,
  admin: createClient(url, serviceKey, { auth }),
  settings: {
    clientId: Deno.env.get("FHUB_GITHUB_CLIENT_ID"),
    clientSecret: Deno.env.get("FHUB_GITHUB_CLIENT_SECRET"),
    sessionKey: Deno.env.get("FHUB_GITHUB_SESSION_KEY"),
    webhookSecret: Deno.env.get("FHUB_GITHUB_WEBHOOK_SECRET"),
  },
  authenticate: async (jwt: string) => {
    const client = createClient(url, anonymousKey, { auth, global: { headers: { Authorization: `Bearer ${jwt}` } } });
    const { data } = await client.auth.getUser(jwt);
    return { user: data.user, client };
  },
}));
