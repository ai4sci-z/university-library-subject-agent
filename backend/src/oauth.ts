import { createHash, randomBytes } from "node:crypto";
import { eq, or } from "drizzle-orm";
import { db } from "./db/client.js";
import { users } from "./db/schema.js";
import { env } from "./env.js";

export interface OAuthStartData {
  authorizationUrl: string;
  state: string;
  verifier: string;
}

export interface OAuthUser {
  id: number;
  name: string;
  role: "user" | "admin" | "expert";
}

type JsonRecord = Record<string, unknown>;

function optionalUrl(value: string | undefined) {
  return value && value.length > 0 ? value : undefined;
}

export function oauthConfigured() {
  return Boolean(
    env.OAUTH_ENABLED &&
    optionalUrl(env.OAUTH_AUTHORIZE_URL) &&
    optionalUrl(env.OAUTH_TOKEN_URL) &&
    optionalUrl(env.OAUTH_USERINFO_URL) &&
    env.OAUTH_CLIENT_ID &&
    env.OAUTH_CLIENT_SECRET &&
    optionalUrl(env.OAUTH_REDIRECT_URI)
  );
}

function base64Url(buffer: Buffer) {
  return buffer.toString("base64url");
}

function textValue(source: JsonRecord, keys: string[]) {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number") return String(value);
  }
  return undefined;
}

export function createOAuthStart(): OAuthStartData {
  if (!oauthConfigured()) throw new Error("OAuth provider is not configured");
  const state = base64Url(randomBytes(24));
  const verifier = base64Url(randomBytes(48));
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const url = new URL(env.OAUTH_AUTHORIZE_URL!);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", env.OAUTH_CLIENT_ID!);
  url.searchParams.set("redirect_uri", env.OAUTH_REDIRECT_URI!);
  url.searchParams.set("scope", env.OAUTH_SCOPES);
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  return { authorizationUrl: url.toString(), state, verifier };
}

async function exchangeCode(code: string, verifier: string) {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: env.OAUTH_REDIRECT_URI!,
    client_id: env.OAUTH_CLIENT_ID!,
    client_secret: env.OAUTH_CLIENT_SECRET!,
    code_verifier: verifier
  });
  const tokenResponse = await fetch(env.OAUTH_TOKEN_URL!, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body
  });
  if (!tokenResponse.ok) throw new Error(`OAuth token exchange failed with status ${tokenResponse.status}`);
  const token = await tokenResponse.json() as JsonRecord;
  const accessToken = textValue(token, ["access_token"]);
  if (!accessToken) throw new Error("OAuth provider did not return an access token");
  return accessToken;
}

async function loadProviderProfile(accessToken: string) {
  const response = await fetch(env.OAUTH_USERINFO_URL!, {
    headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" }
  });
  if (!response.ok) throw new Error(`OAuth user-info request failed with status ${response.status}`);
  const profile = await response.json() as JsonRecord;
  const providerId = textValue(profile, ["sub", "unionId", "unionid", "id", "user_id"]);
  if (!providerId) throw new Error("OAuth provider did not return a stable user identifier");
  const providerKey = env.OAUTH_PROVIDER_NAME.toLowerCase().replace(/[^a-z0-9_-]/g, "-");
  const unionId = `${providerKey}:${providerId}`;
  const fallbackEmailId = createHash("sha256").update(unionId).digest("hex").slice(0, 24);
  return {
    unionId,
    name: textValue(profile, ["name", "nickname", "preferred_username"]) ?? `${env.OAUTH_PROVIDER_NAME}用户`,
    email: textValue(profile, ["email"]) ?? `oauth-${fallbackEmailId}@users.invalid`,
    avatarUrl: textValue(profile, ["picture", "avatar", "avatar_url"])
  };
}

async function upsertOAuthUser(profile: Awaited<ReturnType<typeof loadProviderProfile>>): Promise<OAuthUser> {
  const [existing] = await db
    .select()
    .from(users)
    .where(or(eq(users.unionId, profile.unionId), eq(users.email, profile.email)))
    .limit(1);
  if (existing) {
    await db
      .update(users)
      .set({
        unionId: existing.unionId ?? profile.unionId,
        name: profile.name,
        avatarUrl: profile.avatarUrl,
        lastSignInAt: new Date()
      })
      .where(eq(users.id, existing.id));
    return { id: existing.id, name: profile.name, role: existing.role };
  }
  const [result] = await db.insert(users).values({
    unionId: profile.unionId,
    name: profile.name,
    email: profile.email,
    avatarUrl: profile.avatarUrl,
    role: "user",
    lastSignInAt: new Date()
  });
  return { id: Number(result.insertId), name: profile.name, role: "user" };
}

export async function finishOAuth(code: string, verifier: string) {
  const accessToken = await exchangeCode(code, verifier);
  const profile = await loadProviderProfile(accessToken);
  return upsertOAuthUser(profile);
}
