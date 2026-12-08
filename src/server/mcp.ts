import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { decodeText, FILE_TYPE_LABELS, FILE_TYPES, isPdf } from "@/lib/file-type";
import { MAX_FILE_BYTES, nameSchema, type Crumb, type Node } from "@/lib/nodes";
import { describeProfile, formatOf, reportFor, rulesetFor, RULESETS, rulesetsFor, type Report, type Ruleset } from "@/lib/report";
import { HttpError } from "./http";
import { contentFor, duplicateModes, fileFor, findFor, list, uploadToAgentFolder, validateUnstored } from "./nodes";
import type { McpUser } from "./oauth";
import { embeddedXml } from "./pdf";
import { statusOf } from "./validate";

/*
 * The MCP server for Claude Code and other MCP clients. Every tool goes through the same access
 * checks as the app's own API with the id of the signed-in user, so a client sees exactly what that
 * person sees in the app and nothing more. See app/api/mcp/route.ts for sign-in.
 * validate_file checks a file it is given and stores nothing. upload_file is the only tool that
 * writes: it stores into the user's Agents folder, which nobody can share (see nodes.ts), and only
 * if the user allowed that when connecting the client.
 */

const STATUS_TEXT: Record<NonNullable<Node["status"]>, string> = {
  einvoice: "valid e-invoice (EN 16931 profile, counts as an e-invoice under § 14 UStG)",
  valid: "valid, but the profile is no full EN 16931 invoice (MINIMUM, BASIC WL, ZUGFeRD 1/2.0)",
  invalid: "invalid: the validator reported errors",
};

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const MAX_CHARS = 200_000;
/** A file of MAX_FILE_BYTES as base64, which validate_file accepts. */
const MAX_BASE64_CHARS = Math.ceil(MAX_FILE_BYTES / 3) * 4;
/** The largest MCP request: a validate_file call with a file of MAX_FILE_BYTES, plus room for the JSON around it. */
export const MAX_REQUEST_BYTES = MAX_BASE64_CHARS + 1024 * 1024;

function pathText(path: Crumb[]) {
  return path.length ? path.map((crumb) => crumb.name).join(" / ") : "(top level)";
}

/** A node in the shape the tools return: what it is, its check result, and what the user may do. */
function describe(node: Node) {
  const file = node.kind === "file";
  return {
    id: node.id,
    kind: node.kind,
    name: node.name,
    ...(file && {
      type: node.type,
      format: node.type === "invoice" ? (formatOf(node.profile) ?? describeProfile(node.profile)?.name ?? null) : FILE_TYPE_LABELS[node.type as keyof typeof FILE_TYPE_LABELS],
      status: node.status,
      statusText: node.status ? STATUS_TEXT[node.status] : node.type === "invoice" ? "not checked (the validator could not read it or was unavailable)" : "not an invoice, not checked",
      size: node.size,
      uploadedBy: node.uploadedByYou ? "you" : node.uploadedBy,
    }),
    updatedAt: node.updatedAt,
    access: node.access,
    owner: node.owner ?? "you",
    ...(node.agent && { agentFolder: true }),
  };
}

/** A report as get_file and validate_file return it, read with the ruleset where the report offers it. */
function validation(report: Report, ruleset: Ruleset | undefined) {
  const available = rulesetsFor(report);
  const used = rulesetFor(report, ruleset);
  return {
    ruleset: used,
    rulesetsAvailable: available,
    xrechnungRulesetAvailable: available.includes("xrechnung"),
    profileName: describeProfile(report.profile)?.name ?? null,
    ...reportFor(report, used),
  };
}

/** The bytes of a file passed to validate_file or upload_file, either as text or as base64. */
function passedBytes({ content, contentBase64 }: { content?: string; contentBase64?: string }) {
  if ((content === undefined) === (contentBase64 === undefined)) throw new HttpError(400, "Entweder content oder contentBase64 angeben");
  // Text arrives decoded and goes out as UTF-8, so a declaration naming another encoding would mislead the validator.
  if (content !== undefined) return new TextEncoder().encode(content.replace(/^(﻿?<\?xml[^>]*?\sencoding\s*=\s*)(["'])[^"']*\2/, "$1$2UTF-8$2"));
  const clean = contentBase64!.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 === 1) throw new HttpError(400, "contentBase64 ist kein gültiges Base64");
  return new Uint8Array(Buffer.from(clean, "base64"));
}

function json(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

/** Access errors read as the app shows them ("Nicht gefunden"); anything else stays in the server log. */
function tool<Args>(run: (args: Args) => Promise<unknown>) {
  return async (args: Args): Promise<CallToolResult> => {
    try {
      return json(await run(args));
    } catch (error) {
      if (error instanceof HttpError) return { isError: true, content: [{ type: "text", text: error.message }] };
      console.error("MCP tool failed", error);
      return { isError: true, content: [{ type: "text", text: "Das hat nicht geklappt" }] };
    }
  };
}

const id = z.uuid();
const passedFile = {
  content: z.string().max(MAX_FILE_BYTES).optional().describe("The file as text, for XML"),
  contentBase64: z.string().max(MAX_BASE64_CHARS).optional().describe("The file base64-encoded, for a PDF or any file"),
};

export function mcpServer({ id: userId, email, canUpload }: McpUser) {
  const server = new McpServer(
    { name: "e-invoice-validator", version: "1.1.0" },
    {
      instructions: `Access to the files of ${email} in E-Invoice Validator: e-invoices (ZUGFeRD/Factur-X PDFs, XRechnung and other CII or UBL XML), IDocs, EDIFACT, CSV, JSON and text files, with the stored result of the Mustang validator for each invoice. You see exactly what this person sees in the app: their own folders and what others shared with them. Start with list_folder or find_files, then get_file for the validation report and read_file for the content. validate_file checks an invoice you pass in (for example a local file) with the same validator and stores neither the file nor the result. upload_file stores a file in this person's Agents folder, the only place you can write to, so they can open it in the app; nothing else in their files can be changed here.${canUpload ? "" : " This connection was not allowed to upload, so upload_file fails until the person connects again and allows it."}`,
    },
  );

  server.registerTool(
    "list_folder",
    {
      title: "List a folder",
      description:
        "Lists a folder's folders and files with their type, format (ZUGFeRD, XRechnung, Peppol, IDoc, …) and validation status. Without folderId it lists the top level: the user's own folders and files plus what others shared with them.",
      inputSchema: { folderId: id.optional().describe("Folder id from an earlier result; omit for the top level") },
      annotations: READ_ONLY,
    },
    tool(async ({ folderId }: { folderId?: string }) => {
      const listing = await list(userId, folderId ?? null);
      return { path: pathText(listing.path), access: listing.access, items: listing.items.map(describe) };
    }),
  );

  server.registerTool(
    "find_files",
    {
      title: "Find files",
      description:
        "Finds files across everything the user can see (or below one folder), newest first. Filter by part of the name, validation status or file type. status 'unchecked' finds invoices without a validation result.",
      inputSchema: {
        name: z.string().max(200).optional().describe("Part of the file name, case does not matter"),
        status: z.enum(["einvoice", "valid", "invalid", "unchecked"]).optional(),
        type: z.enum(FILE_TYPES).optional().describe("invoice covers every PDF and every CII or UBL invoice XML"),
        folderId: id.optional().describe("Only search below this folder"),
        limit: z.number().int().min(1).max(100).default(50),
      },
      annotations: READ_ONLY,
    },
    tool(async (filter: Parameters<typeof findFor>[1]) => {
      const found = await findFor(userId, filter);
      return found.map(({ node, path }) => ({ ...describe(node), folder: pathText(path), folderId: node.parentId }));
    }),
  );

  server.registerTool(
    "get_file",
    {
      title: "Get a file and its validation report",
      description:
        "Returns a file's details and the stored Mustang validation report: overall result, PDF/A and XML result, the profile, and every finding with severity, rule id (e.g. BR-DE-15), message, XPath location and the business terms (BT-…) it concerns. ruleset 'xrechnung' reads the report as an XRechnung check (only offered for BASIC and EN 16931 profiles, like in the app). ruleset 'slowakei' adds the Peppol BIS Billing rules with the Slovak rules SK-R-…, which Slovakia requires (only offered for UBL files checked since these rules came in). Without ruleset, files that declare Peppol BIS read as 'slowakei', all others as 'zugferd'.",
      inputSchema: { fileId: id, ruleset: z.enum(RULESETS).optional() },
      annotations: READ_ONLY,
    },
    tool(async ({ fileId, ruleset }: { fileId: string; ruleset?: Ruleset }) => {
      const { node, path, report } = await fileFor(userId, fileId);
      return { file: describe(node), folder: pathText(path), folderId: node.parentId, validation: report && validation(report, ruleset) };
    }),
  );

  server.registerTool(
    "read_file",
    {
      title: "Read a file's content",
      description:
        "Returns the text of a file. For a PDF it returns the invoice XML embedded in it (factur-x.xml, zugferd-invoice.xml, …), since the PDF itself is binary. Long files come in parts: pass offset to read on.",
      inputSchema: {
        fileId: id,
        offset: z.number().int().min(0).default(0).describe("Character to start at"),
        maxChars: z.number().int().min(1).max(MAX_CHARS).default(50_000),
      },
      annotations: READ_ONLY,
    },
    tool(async ({ fileId, offset, maxChars }: { fileId: string; offset: number; maxChars: number }) => {
      const { name, object } = await contentFor(userId, fileId);
      const bytes = await object.bytes();
      let text: string;
      let source: string;
      if (isPdf(bytes)) {
        const embedded = await embeddedXml(bytes).catch((error) => {
          console.error(`Reading the attachments of ${name} failed`, error);
          throw new HttpError(422, "Die PDF ließ sich nicht lesen");
        });
        if (!embedded) return { name, note: "PDF without an embedded invoice XML, so there is no text to return." };
        text = embedded.xml;
        source = `XML embedded in the PDF as ${embedded.name}`;
      } else {
        const decoded = decodeText(bytes);
        if (decoded === null) return { name, note: "Binary file without readable text." };
        text = decoded;
        source = "file content";
      }
      const part = text.slice(offset, offset + maxChars);
      const end = offset + part.length;
      return { name, source, totalChars: text.length, offset, ...(end < text.length && { nextOffset: end }), text: part };
    }),
  );

  server.registerTool(
    "validate_file",
    {
      title: "Validate an invoice without storing it",
      description:
        "Checks an e-invoice you pass in (ZUGFeRD/Factur-X PDF, XRechnung or other CII or UBL XML) with the same Mustang validator as the app and returns the report in the shape of get_file. Neither the file nor the report is stored: nothing appears in the user's folders and nothing there changes. Pass XML as text in content, or any file (a PDF must) base64-encoded in contentBase64, up to 50 MB. ruleset 'xrechnung' or 'slowakei' reads the report as an XRechnung or Slovak check, like in get_file.",
      inputSchema: {
        name: z.string().min(1).max(255).default("rechnung").describe("File name, e.g. rechnung.xml; it appears in the validator's messages"),
        ...passedFile,
        ruleset: z.enum(RULESETS).optional(),
      },
      // Reads nothing of the user's and writes nothing anywhere; the same file gives the same report.
      annotations: READ_ONLY,
    },
    tool(async ({ name, ruleset, ...passed }: { name: string; content?: string; contentBase64?: string; ruleset?: Ruleset }) => {
      const bytes = passedBytes(passed);
      const report = await validateUnstored(bytes, name);
      const status = statusOf(report);
      return {
        name,
        size: bytes.byteLength,
        stored: false,
        format: formatOf(report.profile) ?? describeProfile(report.profile)?.name ?? null,
        status,
        statusText: STATUS_TEXT[status],
        validation: validation(report, ruleset),
      };
    }),
  );

  server.registerTool(
    "upload_file",
    {
      title: "Upload a file to the Agents folder",
      description:
        "Stores a file in the user's Agents folder in E-Invoice Validator and returns it like get_file, with the validation report for an invoice. The Agents folder is the only place this tool writes to: it lies at the user's top level, is created on the first upload, and neither it nor anything in it can be shared, so only the user sees what you upload. Accepts the same files as the app (PDF, CII or UBL XML, IDoc, EDIFACT, CSV, JSON, text), up to 50 MB: XML and other text in content, a PDF or any file base64-encoded in contentBase64. If the folder already has a file of that name, onDuplicate 'keep' (default) stores the new one as 'name (2).xml', 'replace' overwrites the old one's content. Use validate_file instead when the user does not need to keep the file.",
      inputSchema: {
        name: nameSchema.describe("File name with its ending, e.g. rechnung.xml"),
        ...passedFile,
        onDuplicate: z.enum(duplicateModes).default("keep"),
        ruleset: z.enum(RULESETS).optional(),
      },
      // Writes only into the Agents folder, but 'replace' overwrites a file there, and every call with 'keep' adds one.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    tool(
      async ({ name, onDuplicate, ruleset, ...passed }: { name: string; content?: string; contentBase64?: string; onDuplicate: (typeof duplicateModes)[number]; ruleset?: Ruleset }) => {
        if (!canUpload) throw new HttpError(403, "Diese Verbindung darf nichts hochladen. Verbinde die Anwendung neu und erlaube dabei das Hochladen in den Agents-Ordner.");
        const { node, path, report } = await uploadToAgentFolder(userId, passedBytes(passed), name, onDuplicate);
        return { file: describe(node), folder: pathText(path), folderId: node.parentId, validation: report && validation(report, ruleset) };
      },
    ),
  );

  return server;
}
