import Link from "next/link"
import { CheckoutForm } from "@/components/shop/checkout-form"
import { checkoutConfig, getSandboxCheckoutItems } from "@/lib/checkout"

export const metadata = { title: "Checkout", robots: { index: false, follow: false } }

export default async function CheckoutPage({ searchParams }: PageProps<"/checkout">) {
  const config = checkoutConfig()
  const { item, testItem } = await searchParams
  const itemId = typeof item === "string" ? item : undefined
  const sandbox = config?.mode === "sandbox"
  const testItems = sandbox && testItem !== undefined ? await getSandboxCheckoutItems(testItem) : undefined
  return <div className="wrap section page-top-compact">
    <p className="eyebrow">{sandbox ? "PayHere sandbox" : "Your order"}</p>
    <h1 className="mt-4">Checkout</h1>
    {config ? <CheckoutForm
      key={testItems?.map(({ id }) => id).join(",") ?? itemId ?? "cart"}
      itemId={itemId} shipping={config.shipping} sandbox={sandbox} testItems={testItems}
    /> : (
      <div className="mt-6 space-y-5">
        <p>Online payment is currently unavailable. You can ask us about the stones in your cart.</p>
        <Link className="pill pill-primary" href="/shop">Back to the shop</Link>
      </div>
    )}
  </div>
}
