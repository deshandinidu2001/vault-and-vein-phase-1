export function sandboxCheckoutUrl(ids: readonly string[]) {
  const url = new URL("/checkout", "https://sandbox.vaultvein.com")
  for (const id of ids) url.searchParams.append("testItem", id)
  return url.href
}
