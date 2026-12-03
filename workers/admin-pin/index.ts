import { derivePinHash } from "../../src/lib/pin-scrypt"

export class AdminPinHasher {
  async fetch(request: Request) {
    if (request.method !== "POST") return new Response(null, { status: 405 })
    const input = Buffer.from(await request.arrayBuffer())
    if (input.length !== 48) return new Response(null, { status: 400 })
    const key = await derivePinHash(input.subarray(0, 32), input.subarray(32))
    return new Response(new Uint8Array(key))
  }
}

const adminPinWorker = {
  fetch() {
    return new Response(null, { status: 404 })
  },
}

export default adminPinWorker
