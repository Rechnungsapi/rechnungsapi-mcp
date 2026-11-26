import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { RechnungsApiClient, RechnungsApiError } from "rechnungsapi-sdk"
import { z } from "zod"

const invoiceJsonSchema = z
  .record(z.string(), z.unknown())
  .describe(
    "Structured invoice data as a JSON object: header, seller, buyer, line items, VAT, totals and payment instructions " +
      "(EN 16931 business terms). Field reference: https://rechnungsapi.de/api-docs#invoice-object",
  )

const transportSchema = z
  .record(z.string(), z.unknown())
  .optional()
  .describe(
    "Optional email delivery: when set, the generated invoice is also sent by email in the same call. " +
      "Options: https://rechnungsapi.de/api-docs#email-transport",
  )

/** Wraps a client call so thrown RechnungsApiError/generic errors become MCP tool errors instead of crashing the server. */
async function asToolResult(fn: () => Promise<unknown>) {
  try {
    const result = await fn()
    return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] }
  } catch (error) {
    if (error instanceof RechnungsApiError) {
      return {
        isError: true,
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ status: error.status, message: error.message, body: error.body }, null, 2),
          },
        ],
      }
    }
    const message = error instanceof Error ? error.message : String(error)
    return { isError: true, content: [{ type: "text" as const, text: message }] }
  }
}

export function registerTools(server: McpServer, client: RechnungsApiClient): void {
  server.registerTool(
    "create_zugferd_invoice",
    {
      title: "Create ZUGFeRD invoice",
      description:
        "Create a ZUGFeRD PDF/A-3 e-invoice (visual PDF with embedded XRechnung XML) from structured invoice JSON plus a visual PDF template.",
      inputSchema: {
        invoice: invoiceJsonSchema,
        invoicePdf64: z.string().describe("Base64-encoded visual PDF the XML will be embedded into"),
        transport: transportSchema,
      },
    },
    async ({ invoice, invoicePdf64, transport }) =>
      asToolResult(() => client.createZugferdFromJson(invoice, invoicePdf64, { transport })),
  )

  server.registerTool(
    "create_xrechnung",
    {
      title: "Create XRechnung (XML)",
      description: "Create an XRechnung XML document from structured invoice JSON.",
      inputSchema: {
        invoice: invoiceJsonSchema,
        transport: transportSchema,
      },
    },
    async ({ invoice, transport }) => asToolResult(() => client.createXRechnungFromJson(invoice, { transport })),
  )

  server.registerTool(
    "create_zugferd_invoice_from_template",
    {
      title: "Create ZUGFeRD invoice from a template",
      description:
        "Create a ZUGFeRD invoice PDF from structured invoice JSON, laid out with one of your own invoice templates " +
        "(templateId). Unlike create_zugferd_invoice, no visual PDF has to be supplied. The response carries the PDF as " +
        "base64 (filecontentB64). Pass idempotencyKey to make retries safe: the same key with the same invoice replays the " +
        "first response and uses no credits.",
      inputSchema: {
        invoice: invoiceJsonSchema,
        templateId: z.string().describe("ID of one of the invoice templates stored in your RechnungsAPI account"),
        invoiceFilename: z.string().optional().describe("Custom file name for the generated PDF (also used for the email attachment)"),
        invoicePassthrough: z
          .boolean()
          .optional()
          .describe(
            "API default is true: the document is only returned in the response. Set false to also store it, so it can be " +
              "downloaded from the invoice list in your account later.",
          ),
        idempotencyKey: z
          .string()
          .optional()
          .describe(
            "Any unique string, e.g. a UUID, sent as the Idempotency-Key request header. The same key with an identical " +
              "invoice within 24 hours returns the first response instead of creating a new invoice; with a different invoice " +
              "it is rejected with 409.",
          ),
        transport: transportSchema,
      },
    },
    async ({ invoice, templateId, invoiceFilename, invoicePassthrough, idempotencyKey, transport }) =>
      asToolResult(() =>
        client.createInvoicePdfFromJson(invoice, templateId, { invoiceFilename, invoicePassthrough, idempotencyKey, transport }),
      ),
  )

  server.registerTool(
    "send_email",
    {
      title: "Send an email",
      description:
        "Send a real email through RechnungsAPI's email delivery, independent of creating an invoice (needs the email " +
        "delivery add-on on the account). Subject and message may contain {placeholders} that are filled from `content`; " +
        "attachments are passed as base64. The response carries a resendToken for resend_email.",
      inputSchema: {
        sender: z.string().describe("Sender email address"),
        senderName: z.string().optional().describe("Sender display name"),
        receiver: z.string().describe("Recipient address; comma-separated for several"),
        cc: z.string().optional().describe("CC addresses, comma-separated"),
        bcc: z.string().optional().describe("BCC addresses, comma-separated"),
        subject: z.string().describe("Subject; may contain {placeholders}"),
        message: z.string().describe("Body as plain text or full HTML; may contain {placeholders}"),
        content: z
          .record(z.string(), z.string())
          .optional()
          .describe('Values for the {placeholders}, e.g. { "invoicenumber": "RE-2026-001" } fills {invoicenumber}'),
        attachments: z
          .array(
            z.object({
              fileName: z.string().describe("File name including extension, e.g. rechnung.pdf"),
              fileBase64: z.string().describe("Base64-encoded file content"),
            }),
          )
          .optional()
          .describe("Files to attach"),
      },
    },
    async (email) => asToolResult(() => client.sendEmail(email)),
  )

  server.registerTool(
    "resend_email",
    {
      title: "Resend an email",
      description:
        "Resend an email that was sent before to its original recipients, without generating the document again. Takes the " +
        "resendToken from the response of a create_* call that used `transport`, or of send_email.",
      inputSchema: {
        resendToken: z.string().describe("The resendToken from the earlier response"),
      },
    },
    async ({ resendToken }) => asToolResult(() => client.resendEmail(resendToken)),
  )

  server.registerTool(
    "create_zugferd_pdf",
    {
      title: "Embed XRechnung XML into a PDF",
      description: "Embed an existing XRechnung XML document into a visual PDF to produce a ZUGFeRD PDF.",
      inputSchema: {
        invoicePdf64: z.string().describe("Base64-encoded visual PDF"),
        xrechnungXml: z.string().describe("XRechnung XML to embed"),
      },
    },
    async ({ invoicePdf64, xrechnungXml }) => asToolResult(() => client.createZugferdPdf(invoicePdf64, xrechnungXml)),
  )

  server.registerTool(
    "extract_xrechnung_from_zugferd",
    {
      title: "Extract XRechnung from ZUGFeRD PDF",
      description: "Extract the embedded XRechnung XML from a ZUGFeRD PDF and return it as structured JSON.",
      inputSchema: {
        zugferd64: z.string().describe("Base64-encoded ZUGFeRD PDF"),
      },
    },
    async ({ zugferd64 }) => asToolResult(() => client.extractXRechnungFromZugferd(zugferd64)),
  )

  server.registerTool(
    "validate_xrechnung_xml",
    {
      title: "Validate XRechnung XML",
      description: "Validate an XRechnung XML document against schema and business rules.",
      inputSchema: {
        xml: z.string().describe("The XRechnung XML content to validate"),
      },
    },
    async ({ xml }) => asToolResult(() => client.validateXRechnungXml(xml)),
  )

  server.registerTool(
    "validate_zugferd_pdf",
    {
      title: "Validate ZUGFeRD PDF",
      description: "Validate a ZUGFeRD PDF's embedded XML content.",
      inputSchema: {
        zugferdFile64: z.string().describe("Base64-encoded ZUGFeRD PDF"),
        comparePDF2XML: z.boolean().optional().describe("Also cross-check the embedded XML against the visual PDF content"),
      },
    },
    async ({ zugferdFile64, comparePDF2XML }) =>
      asToolResult(() => client.validateZugferdPdf(zugferdFile64, { comparePDF2XML })),
  )

  server.registerTool(
    "analyze_pdf_invoice",
    {
      title: "Analyze a PDF/scanned invoice",
      description:
        "Extract structured invoice JSON from a scanned or digital PDF/PNG/JPEG/TIFF invoice using the high-accuracy analyzer.",
      inputSchema: {
        pdfBase64: z.string().describe("Base64-encoded PDF, PNG, JPEG, or TIFF invoice"),
        withLineItems: z.boolean().optional().describe("Also extract individual line items"),
      },
    },
    async ({ pdfBase64, withLineItems }) =>
      asToolResult(() => client.analyzePdfInvoiceV2(pdfBase64, withLineItems ?? false)),
  )

  server.registerTool(
    "analyze_pdf_invoice_async_submit",
    {
      title: "Submit a large PDF invoice for async analysis",
      description:
        "Submit a large scanned/PDF invoice for asynchronous analysis (for files too large for the synchronous analyzer). " +
        "Returns a job_id — poll it with analyze_pdf_invoice_async_status.",
      inputSchema: {
        pdfBase64: z.string().describe("Base64-encoded PDF, PNG, JPEG, or TIFF invoice"),
        withLineItems: z.boolean().optional().describe("Also extract individual line items"),
      },
    },
    async ({ pdfBase64, withLineItems }) =>
      asToolResult(() => client.analyzePdfInvoiceAsync(pdfBase64, withLineItems)),
  )

  server.registerTool(
    "analyze_pdf_invoice_async_status",
    {
      title: "Check async PDF analysis status",
      description: "Poll the status of an asynchronous PDF invoice analysis job submitted via analyze_pdf_invoice_async_submit.",
      inputSchema: {
        jobId: z.string().describe("The job_id returned by analyze_pdf_invoice_async_submit"),
      },
    },
    async ({ jobId }) => asToolResult(() => client.getAnalysisStatus(jobId)),
  )

  server.registerTool(
    "create_zugferd_from_pdf",
    {
      title: "Convert a PDF/scan directly into a ZUGFeRD PDF",
      description:
        "Convert a PDF or scanned image invoice directly into a validated ZUGFeRD PDF/A-3 in one call " +
        "(analyzes, validates, and embeds in a single step).",
      inputSchema: {
        pdfBase64: z.string().describe("Base64-encoded PDF, PNG, JPEG, or TIFF invoice"),
        fileName: z.string().optional().describe("Original filename, used to name the resulting PDF"),
      },
    },
    async ({ pdfBase64, fileName }) => asToolResult(() => client.createZugferdFromPdf(pdfBase64, fileName)),
  )
}
