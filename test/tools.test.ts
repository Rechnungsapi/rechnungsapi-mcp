import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { startMcpHttp, startUpstream } from "./helpers.js"

let upstream: Awaited<ReturnType<typeof startUpstream>>
let server: Awaited<ReturnType<typeof startMcpHttp>>
let client: Client

beforeAll(async () => {
  upstream = await startUpstream()
  server = await startMcpHttp({ RECHNUNGSAPI_BASE_URL: upstream.url, RECHNUNGSAPI_V2_BASE_URL: upstream.url })
  client = new Client({ name: "vitest", version: "1.0.0" })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${server.base}/mcp`), {
      requestInit: { headers: { Authorization: "Bearer tok-tools" } },
    }),
  )
})

afterAll(async () => {
  await client?.close()
  await server?.stop()
  await upstream?.close()
})

describe("what an AI client is told about the server", () => {
  it("sends instructions that say what the server does and link the API documentation", () => {
    const text = client.getInstructions() ?? ""
    expect(text).toContain("e-invoices")
    expect(text).toContain("https://rechnungsapi.de/api-docs")
    expect(text).toContain("analyze_pdf_invoice_async_submit")
  })

  it("gives every tool a description and an object input schema", async () => {
    const { tools } = await client.listTools()
    expect(tools).toHaveLength(13)
    for (const tool of tools) {
      expect(tool.description, tool.name).toBeTruthy()
      expect(tool.inputSchema.type, tool.name).toBe("object")
    }
  })

  it.each(["create_zugferd_invoice", "create_xrechnung"])("%s: `invoice` is a required object that points at the field reference", async (name) => {
    const { tools } = await client.listTools()
    const schema = tools.find((t) => t.name === name)!.inputSchema as {
      properties: Record<string, { type?: string; description?: string }>
      required?: string[]
    }
    expect(schema.required).toContain("invoice")
    expect(schema.properties.invoice.type).toBe("object")
    expect(schema.properties.invoice.description).toContain("https://rechnungsapi.de/api-docs#invoice-object")
  })

  it.each(["create_zugferd_invoice", "create_xrechnung"])("%s: `transport` is an optional object that points at the email docs", async (name) => {
    const { tools } = await client.listTools()
    const schema = tools.find((t) => t.name === name)!.inputSchema as {
      properties: Record<string, { type?: string; description?: string }>
      required?: string[]
    }
    expect(schema.required ?? []).not.toContain("transport")
    expect(schema.properties.transport.type).toBe("object")
    expect(schema.properties.transport.description).toContain("https://rechnungsapi.de/api-docs#email-transport")
  })
})

describe("create_zugferd_invoice_from_template", () => {
  it("sends the template, options and transport in the body, and the idempotency key as a header only", async () => {
    const before = upstream.requests.length
    const res = await client.callTool({
      name: "create_zugferd_invoice_from_template",
      arguments: {
        invoice: { invoiceNumber: "RE-1", note: "Größe ö" },
        templateId: "tpl-42",
        invoiceFilename: "re-1.pdf",
        invoicePassthrough: false,
        idempotencyKey: "uuid-1",
        transport: { type: "email", useTransport: true },
      },
    })
    expect(res.isError).toBeFalsy()
    const sent = upstream.requests.slice(before)
    expect(sent).toHaveLength(1)
    expect(sent[0].idempotencyKey).toBe("uuid-1")
    expect(JSON.parse(sent[0].body)).toEqual({
      invoice: { invoiceNumber: "RE-1", note: "Größe ö" },
      templateId: "tpl-42",
      invoiceFilename: "re-1.pdf",
      invoicePassthrough: false,
      transport: { type: "email", useTransport: true },
    })
  })

  it("sends only invoice and templateId, and no idempotency header, when nothing else is given", async () => {
    const before = upstream.requests.length
    await client.callTool({ name: "create_zugferd_invoice_from_template", arguments: { invoice: { n: 1 }, templateId: "t" } })
    expect(upstream.requests[before].idempotencyKey).toBeUndefined()
    expect(JSON.parse(upstream.requests[before].body)).toEqual({ invoice: { n: 1 }, templateId: "t" })
  })

  it("rejects a call without a templateId without calling the API", async () => {
    const before = upstream.requests.length
    const outcome = await client.callTool({ name: "create_zugferd_invoice_from_template", arguments: { invoice: { n: 1 } } }).then(
      (r) => r.isError === true,
      () => true,
    )
    expect(outcome).toBe(true)
    expect(upstream.requests.length).toBe(before)
  })
})

describe("send_email and resend_email", () => {
  const mail = { sender: "rechnung@firma.de", receiver: "kunde@example.com", subject: "Rechnung {invoicenumber}", message: "Hallo" }

  it("send_email wraps the mail in an email transport that is switched on", async () => {
    const before = upstream.requests.length
    const attachments = [{ fileName: "re.pdf", fileBase64: "JVBERi0=" }]
    const res = await client.callTool({
      name: "send_email",
      arguments: { ...mail, senderName: "Firma", cc: "cc@example.com", bcc: "bcc@example.com", content: { invoicenumber: "RE-1" }, attachments },
    })
    expect(res.isError).toBeFalsy()
    const sent = upstream.requests.slice(before)
    expect(sent).toHaveLength(1)
    expect(JSON.parse(sent[0].body)).toEqual({
      transport: {
        type: "email",
        useTransport: true,
        email: { ...mail, senderName: "Firma", cc: "cc@example.com", bcc: "bcc@example.com", content: { invoicenumber: "RE-1" }, attachments },
      },
    })
  })

  it("send_email leaves out the optional fields that were not given", async () => {
    const before = upstream.requests.length
    await client.callTool({ name: "send_email", arguments: mail })
    expect(JSON.parse(upstream.requests[before].body)).toEqual({ transport: { type: "email", useTransport: true, email: mail } })
  })

  it.each([["receiver"], ["subject"], ["message"], ["sender"]])("send_email without `%s` is rejected without calling the API", async (missing) => {
    const before = upstream.requests.length
    const args: Record<string, unknown> = { ...mail }
    delete args[missing]
    const outcome = await client.callTool({ name: "send_email", arguments: args }).then(
      (r) => r.isError === true,
      () => true,
    )
    expect(outcome).toBe(true)
    expect(upstream.requests.length).toBe(before)
  })

  it("resend_email sends just the token", async () => {
    const before = upstream.requests.length
    await client.callTool({ name: "resend_email", arguments: { resendToken: "R-1" } })
    expect(JSON.parse(upstream.requests[before].body)).toEqual({ resendToken: "R-1" })
  })
})

describe("the invoice travels to the API exactly as given", () => {
  const invoice = {
    invoiceNumber: "RE-2026-001",
    issueDate: "2026-10-02",
    currency: "EUR",
    seller: { name: "Müller & Söhne GmbH", address: { street: "Hauptstraße 1", zip: "10115", city: "Berlin" }, vatId: "DE123456789" },
    lines: [
      { position: 1, description: "Beratung \"Premium\" — 3,5 h", quantity: 3.5, unitPrice: 119.99, vatRate: 19, discount: null, taxExempt: false },
      { position: 2, description: "Reisekosten", quantity: 1, unitPrice: 0.1 + 0.2, vatRate: 7, tags: ["a", "b", []] },
    ],
    note: "x".repeat(50_000),
    empty: {},
  }

  it("keeps nested objects, arrays, numbers, booleans, null and unicode intact", async () => {
    const before = upstream.requests.length
    const res = await client.callTool({ name: "create_xrechnung", arguments: { invoice, transport: { method: "email", to: ["a@example.com"] } } })
    expect(res.isError).toBeFalsy()
    const sent = upstream.requests.slice(before)
    expect(sent).toHaveLength(1)
    expect(sent[0].url).toBe("/api/v1/zugferd/createXinvoiceFromJson")
    expect(JSON.parse(sent[0].body)).toEqual({ invoice, transport: { method: "email", to: ["a@example.com"] } })
  })

  it("omits `transport` entirely when it isn't given", async () => {
    const before = upstream.requests.length
    await client.callTool({ name: "create_xrechnung", arguments: { invoice: { n: 1 } } })
    expect(JSON.parse(upstream.requests[before].body)).toEqual({ invoice: { n: 1 } })
  })

  it.each([
    ["a string", "not an object"],
    ["an array", [1, 2]],
    ["a number", 7],
    ["null", null],
  ])("rejects %s as the invoice without calling the API", async (_label, bad) => {
    const before = upstream.requests.length
    const outcome = await client.callTool({ name: "create_xrechnung", arguments: { invoice: bad } }).then(
      (r) => r.isError === true,
      () => true, // a JSON-RPC "invalid params" error is just as good
    )
    expect(outcome).toBe(true)
    expect(upstream.requests.length).toBe(before)
  })

  it("rejects a call with no invoice at all without calling the API", async () => {
    const before = upstream.requests.length
    const outcome = await client.callTool({ name: "create_zugferd_invoice", arguments: { invoicePdf64: "x" } }).then(
      (r) => r.isError === true,
      () => true,
    )
    expect(outcome).toBe(true)
    expect(upstream.requests.length).toBe(before)
  })
})
