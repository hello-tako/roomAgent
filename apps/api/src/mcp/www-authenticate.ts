import { isId } from "@ai-company/domain";
import type { Context } from "hono";
import { resolvePublicOAuthOrigin } from "../mcp-oauth-route";
import { isUltraFlagEnabled } from "../ultra-flags";

export type ApiCtx = Context<{ Bindings: Env; Variables: { requestId: string } }>;

export function buildMcpWwwAuthenticate(c: ApiCtx): string {
  const origin = resolvePublicOAuthOrigin(c.env, c.req.url);
  let metadataUrl = `${origin}/.well-known/oauth-protected-resource/mcp`;
  if (isUltraFlagEnabled(c.env, "V9_ONECLICK_CONNECT_ENABLED")) {
    const rawRoomId = c.req.query("room_id")?.trim() ?? "";
    if (rawRoomId && isId(rawRoomId, "room")) {
      metadataUrl += `?room_id=${encodeURIComponent(rawRoomId)}`;
    }
  }
  return `Bearer resource_metadata="${metadataUrl}"`;
}
