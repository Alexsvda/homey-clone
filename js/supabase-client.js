// Supabase project connection. The anon/public key is safe to ship in
// client code by design — real access control lives in Postgres RLS
// policies and the SECURITY DEFINER functions in supabase/schema.sql.
const SUPABASE_URL = "https://utuwnukxhzsdlkycoqdt.supabase.co";
const SUPABASE_ANON_KEY = "sb_publishable_6MKj6GRKadvMiBB-C72yYg_4C44CNvp";

export const supabase = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
