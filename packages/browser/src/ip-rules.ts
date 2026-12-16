// ---------------------------------------------------------------------------
// n8n Phase B.4-1.1 — these rules now live in `@jarvis/core` (src/net/), so the
// browser and the n8n transport judge destinations with ONE set of tables.
// This file keeps the browser's own import path.
// ---------------------------------------------------------------------------

export { parseIpv4, parseIpv6, parseIpAddress, isBlockedAddress, isPublicAddress, type BlockReason, type ParsedIp } from "@jarvis/core";
