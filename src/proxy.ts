import { type NextRequest, NextResponse } from "next/server"
import { passwordCookie, sessionCookie, unlockedCookie } from "./lib/admin-cookie-names"

export function proxy(request: NextRequest) {
  const path = request.nextUrl.pathname
  const adminRoot = "/vault8@vein@8"
  const admin = path === adminRoot || path.startsWith(adminRoot + "/")
  const navigation = request.method === "GET" || request.method === "HEAD"
  if (admin && navigation && request.nextUrl.hostname === "www.vaultvein.com") {
    // Neon trusts the canonical admin origin. Redirect before presenting a password form.
    const target = new URL("https://vaultvein.com")
    target.pathname = path
    target.search = request.nextUrl.search
    return NextResponse.redirect(target, { headers: { "Cache-Control": "private, no-store" } })
  }
  const protectedPage = path === adminRoot || path === adminRoot + "/account" || path.startsWith(adminRoot + "/products/")
  if (protectedPage && navigation) {
    const hasPasswordSession = Boolean(request.cookies.get(sessionCookie)?.value && request.cookies.get(passwordCookie)?.value)
    if (!hasPasswordSession || !request.cookies.get(unlockedCookie)?.value) {
      // Cookie presence only selects a redirect. The admin server guard verifies every proof.
      const target = request.nextUrl.clone()
      target.pathname = adminRoot + (hasPasswordSession ? "/verify" : "/login")
      target.search = ""
      return NextResponse.redirect(target, { headers: { "Cache-Control": "private, no-store" } })
    }
  }
  const paymentHost = process.env.PAYHERE_MODE === "live" ? "https://www.payhere.lk" : "https://sandbox.payhere.lk"
  const nonce = Buffer.from(crypto.randomUUID()).toString("base64")
  const policy = [
    "default-src 'self'", "script-src 'self' 'nonce-" + nonce + "' 'strict-dynamic'" + (process.env.NODE_ENV === "development" ? " 'unsafe-eval'" : ""),
    "script-src-attr 'none'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob: https://res.cloudinary.com",
    "object-src 'none'", "base-uri 'none'", "frame-src 'none'", "frame-ancestors 'none'",
    admin ? "form-action 'self'" : "form-action 'self' " + paymentHost,
  ].join("; ")
  const headers = new Headers(request.headers)
  headers.set("Content-Security-Policy", policy)
  headers.set("x-nonce", nonce)
  const response = NextResponse.next({ request: { headers } })
  response.headers.set("Content-Security-Policy", policy)
  response.headers.set("Cache-Control", "private, no-store")
  // Keep the origin on same-origin admin form submissions before React hydrates.
  response.headers.set("Referrer-Policy", admin ? "same-origin" : request.nextUrl.pathname.startsWith("/order/") ? "no-referrer" : "strict-origin-when-cross-origin")
  return response
}

export const config = { matcher: ["/((?!api/|_next/|images/|brand/|.*\\.[^/]+$).*)", "/shop/:path*", "/vault8@vein@8/:path*", "/order/:path*"] }
