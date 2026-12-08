import type { NextRequest } from "next/server";

// The inbox routes use the same admin key as every other admin page
// (header x-admin-key, kept in the browser under "curio-admin-key").
export function isAdmin(request: NextRequest): boolean {
  const key = process.env.ADMIN_KEY;
  return !!key && request.headers.get("x-admin-key") === key;
}

/** A thread id from the URL: WhatsApp digits only, Algerian mobile form. */
export function cleanThreadPhone(raw: string): string | null {
  const d = decodeURIComponent(raw || "").replace(/\D/g, "");
  return /^\d{8,15}$/.test(d) ? d : null;
}

/** WhatsApp allows free-form replies only within 24 h of the customer's last message. */
export const REPLY_WINDOW_MS = 24 * 3600_000;
