// Messaging hub: templates with merge fields, recipient selection, and channel adapters
// (EMAIL via SMTP, SMS via BulkSMS, WhatsApp via the Meta WhatsApp Cloud API).
// Every adapter runs in "log mode" when its env keys are absent: the message is recorded as SENT
// without leaving the server, so the app works fully offline.
import net from "node:net";
import tls from "node:tls";
import { db } from "./db";
import { formatNAD } from "./money";

export const CHANNELS = ["EMAIL", "SMS", "WHATSAPP"] as const;
export type Channel = (typeof CHANNELS)[number];

export function isChannel(s: string): s is Channel {
  return (CHANNELS as readonly string[]).includes(s);
}

// ---------- Templates ----------

export const MERGE_FIELDS = ["name", "unit", "balance", "reference", "property"] as const;
export type MergeVars = Partial<Record<(typeof MERGE_FIELDS)[number], string>> & Record<string, string | undefined>;

export type TemplateKey = "arrears" | "statement" | "general" | "maintenance" | "meeting";

export const TEMPLATES: Record<TemplateKey, { label: string; subject: string; body: string; defaultAudience: Audience }> = {
  arrears: {
    label: "Arrears reminder",
    subject: "{property}: payment reminder for {unit}",
    body:
      "Dear {name},\n\nOur records show an outstanding balance of {balance} on {unit} at {property}. " +
      "Please pay as soon as possible using payment reference {reference} so that we can match your payment.\n\n" +
      "If you have already paid, please send us your proof of payment. If you are struggling to pay, contact us to discuss an arrangement.\n\nThank you.",
    defaultAudience: "ARREARS",
  },
  statement: {
    label: "Levy / rent statement notice",
    subject: "{property}: your statement for {unit}",
    body:
      "Dear {name},\n\nYour latest statement for {unit} at {property} is available on the portal. " +
      "Your balance is {balance}. Please always use payment reference {reference}.\n\nThank you.",
    defaultAudience: "OWNERS",
  },
  general: {
    label: "General notice",
    subject: "{property}: notice",
    body: "Dear {name},\n\n[Write your notice here]\n\nKind regards,\nThe managing agent",
    defaultAudience: "OWNERS",
  },
  maintenance: {
    label: "Maintenance update",
    subject: "{property}: maintenance update",
    body: "Dear {name},\n\nAn update on maintenance at {property}: [describe the work, dates and any access needed].\n\nKind regards,\nThe managing agent",
    defaultAudience: "OWNERS",
  },
  meeting: {
    label: "Meeting notice",
    subject: "{property}: notice of meeting",
    body:
      "Dear {name},\n\nNotice is given of a meeting of the owners of {property} on [date] at [time], at [venue].\n\n" +
      "The agenda and proxy form are available on the owner portal. If you cannot attend, you may appoint a proxy in writing.\n\nKind regards,\nThe trustees",
    defaultAudience: "OWNERS",
  },
};

export function isTemplateKey(s: string): s is TemplateKey {
  return s in TEMPLATES;
}

/** Replace {field} placeholders. Unknown or empty fields are left visible so the agent notices. */
export function renderTemplate(text: string, vars: MergeVars): string {
  return text.replace(/\{(\w+)\}/g, (m, k: string) => {
    const v = vars[k];
    return v === undefined || v === "" ? m : v;
  });
}

/** Placeholders still unfilled after rendering, e.g. a missing reference. */
export function unfilledFields(text: string): string[] {
  return [...new Set([...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]))];
}

// ---------- Recipients ----------

export const AUDIENCES = ["OWNERS", "TENANTS", "TRUSTEES", "ARREARS", "PARTY"] as const;
export type Audience = (typeof AUDIENCES)[number];

export const AUDIENCE_LABEL: Record<Audience, string> = {
  OWNERS: "All owners",
  TENANTS: "All tenants",
  TRUSTEES: "Trustees",
  ARREARS: "Accounts in arrears only",
  PARTY: "One person",
};

export type Contact = { id: string; name: string; email: string | null; phone: string | null; whatsapp: string | null };

export type UnitRow = {
  unitId: string;
  label: string;
  reference: string;
  balanceCents: number;
  owner: Contact | null;
  tenant: Contact | null;
};

export type Recipient = Contact & { units: string[]; references: string[]; balanceCents: number };

/**
 * Pick recipients for an audience from a property's units. One recipient per person:
 * someone with several units gets one message listing all of them with a combined balance.
 * ARREARS selects whoever is billed for each unit with a positive balance
 * (the tenant for rentals, the owner for schemes).
 */
export function selectRecipients(args: {
  audience: Audience;
  units: UnitRow[];
  rental: boolean;
  trustees?: Contact[];
  party?: Contact | null;
}): Recipient[] {
  const { audience, units, rental } = args;
  const byId = new Map<string, Recipient>();
  const add = (c: Contact | null, u?: UnitRow) => {
    if (!c) return;
    const r = byId.get(c.id) ?? { ...c, units: [], references: [], balanceCents: 0 };
    if (u && !r.units.includes(u.label)) {
      r.units.push(u.label);
      r.references.push(u.reference);
      r.balanceCents += u.balanceCents;
    }
    byId.set(c.id, r);
  };
  const debtorOf = (u: UnitRow) => (rental ? u.tenant : u.owner);

  switch (audience) {
    case "OWNERS":
      for (const u of units) add(u.owner, u);
      break;
    case "TENANTS":
      for (const u of units) add(u.tenant, u);
      break;
    case "ARREARS":
      for (const u of units) if (u.balanceCents > 0) add(debtorOf(u), u);
      break;
    case "TRUSTEES":
      for (const t of args.trustees ?? []) {
        add(t);
        for (const u of units) if (u.owner?.id === t.id) add(t, u);
      }
      break;
    case "PARTY": {
      const p = args.party;
      if (!p) break;
      add(p);
      for (const u of units) if (u.owner?.id === p.id || u.tenant?.id === p.id) add(p, u);
      break;
    }
  }
  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function varsFor(r: Recipient, propertyName: string): MergeVars {
  return {
    name: r.name,
    unit: r.units.join(", "),
    balance: r.units.length ? formatNAD(r.balanceCents) : "",
    reference: r.references.join(", "),
    property: propertyName,
  };
}

/** Namibian numbers to E.164 (+264...). Returns null when it does not look like a phone number. */
export function normalisePhone(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let s = raw.replace(/[\s()-]/g, "");
  if (s.startsWith("00")) s = "+" + s.slice(2);
  if (s.startsWith("0")) s = "+264" + s.slice(1);
  if (/^264\d{8,9}$/.test(s)) s = "+" + s;
  return /^\+\d{9,15}$/.test(s) ? s : null;
}

/** Address for a channel, or null if the person cannot be reached that way. */
export function addressFor(c: Contact, channel: Channel): string | null {
  if (channel === "EMAIL") return c.email && /.+@.+\..+/.test(c.email) ? c.email.trim() : null;
  if (channel === "SMS") return normalisePhone(c.phone);
  return normalisePhone(c.whatsapp) ?? normalisePhone(c.phone);
}

// ---------- Adapters ----------

export type OutgoingMessage = { channel: Channel; to: string; subject?: string | null; body: string; recipientName?: string; propertyName?: string };
export type DispatchResult = { ok: boolean; mode: "live" | "log"; error?: string; providerId?: string };

export function channelMode(channel: Channel, env: Record<string, string | undefined> = process.env): "live" | "log" {
  if (channel === "EMAIL") return env.SMTP_URL ? "live" : "log";
  if (channel === "SMS") return env.BULKSMS_TOKEN ? "live" : "log";
  return env.WHATSAPP_TOKEN && env.WHATSAPP_PHONE_ID ? "live" : "log";
}

/** Build the BulkSMS JSON REST request (https://www.bulksms.com/developer/json/v1/). */
export function bulkSmsRequest(m: OutgoingMessage, token: string) {
  // BULKSMS_TOKEN is "tokenId:tokenSecret" (or an already base64-encoded Basic credential).
  const basic = token.includes(":") ? Buffer.from(token).toString("base64") : token;
  return {
    url: "https://api.bulksms.com/v1/messages",
    init: {
      method: "POST",
      headers: { Authorization: `Basic ${basic}`, "Content-Type": "application/json" },
      body: JSON.stringify([{ to: m.to, body: m.body, encoding: /^[\x00-\x7F]*$/.test(m.body) ? "TEXT" : "UNICODE" }]),
    },
  };
}

/**
 * Build a Meta WhatsApp Cloud API template message. Business-initiated WhatsApp messages must use a
 * pre-approved template; we use one generic template (env WHATSAPP_TEMPLATE, default "propertyos_notice")
 * with three body parameters: {{1}} name, {{2}} property, {{3}} message text.
 */
export function whatsappRequest(m: OutgoingMessage, env: Record<string, string | undefined>) {
  const flat = m.body.replace(/\s*\n+\s*/g, " ").replace(/ {4,}/g, "   ").slice(0, 1000);
  return {
    url: `https://graph.facebook.com/${env.WHATSAPP_API_VERSION || "v21.0"}/${env.WHATSAPP_PHONE_ID}/messages`,
    init: {
      method: "POST",
      headers: { Authorization: `Bearer ${env.WHATSAPP_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to: m.to.replace(/^\+/, ""),
        type: "template",
        template: {
          name: env.WHATSAPP_TEMPLATE || "propertyos_notice",
          language: { code: env.WHATSAPP_TEMPLATE_LANG || "en" },
          components: [
            {
              type: "body",
              parameters: [
                { type: "text", text: m.recipientName || "there" },
                { type: "text", text: m.propertyName || "your property" },
                { type: "text", text: flat },
              ],
            },
          ],
        },
      }),
    },
  };
}

async function postJson(req: { url: string; init: RequestInit }) {
  const res = await fetch(req.url, { ...req.init, signal: AbortSignal.timeout(15_000) });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
  return text;
}

export async function dispatch(m: OutgoingMessage, env: Record<string, string | undefined> = process.env): Promise<DispatchResult> {
  const mode = channelMode(m.channel, env);
  if (mode === "log") {
    console.info(`[messaging:log] ${m.channel} to ${m.to}: ${m.subject ?? m.body.slice(0, 60)}`);
    return { ok: true, mode };
  }
  try {
    if (m.channel === "EMAIL") {
      await smtpSend(env.SMTP_URL!, env.SMTP_FROM || "PropertyOS <no-reply@propertyos.local>", m.to, m.subject || "(no subject)", m.body);
      return { ok: true, mode };
    }
    if (m.channel === "SMS") {
      const text = await postJson(bulkSmsRequest(m, env.BULKSMS_TOKEN!));
      return { ok: true, mode, providerId: safeId(text) };
    }
    const text = await postJson(whatsappRequest(m, env));
    return { ok: true, mode, providerId: safeId(text) };
  } catch (e) {
    return { ok: false, mode, error: e instanceof Error ? e.message : String(e) };
  }
}

function safeId(text: string) {
  try {
    const j = JSON.parse(text);
    return String(j?.[0]?.id ?? j?.messages?.[0]?.id ?? "");
  } catch {
    return undefined;
  }
}

// ---------- Minimal SMTP client (no extra dependency) ----------

/** Encode a header value per RFC 2047 if it is not plain ASCII. */
function encodeHeader(s: string) {
  return /^[\x20-\x7E]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s).toString("base64")}?=`;
}

export function buildMime(from: string, to: string, subject: string, body: string, date = new Date()) {
  const text = body.replace(/\r?\n/g, "\r\n").replace(/^\./gm, "..");
  return [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${encodeHeader(subject)}`,
    `Date: ${date.toUTCString()}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: 8bit",
    "",
    text,
  ].join("\r\n");
}

/**
 * Send one plain-text email over SMTP. SMTP_URL like smtps://user:pass@host:465 (implicit TLS)
 * or smtp://user:pass@host:587 (STARTTLS when offered). Intentionally small: for heavy volume,
 * swap in a provider adapter.
 */
export async function smtpSend(smtpUrl: string, from: string, to: string, subject: string, body: string) {
  const url = new URL(smtpUrl);
  const secure = url.protocol === "smtps:";
  const port = Number(url.port || (secure ? 465 : 587));
  const host = url.hostname;
  const envelopeFrom = (from.match(/<([^>]+)>/)?.[1] ?? from).trim();

  let socket: net.Socket = secure ? tls.connect({ host, port, servername: host }) : net.connect({ host, port });
  socket.setTimeout(20_000);
  let buffer = "";
  let waiting: ((line: string) => void) | null = null;
  let failure: Error | null = null;

  const attach = (s: net.Socket) => {
    s.setEncoding("utf8");
    s.on("data", (chunk: string) => {
      buffer += chunk;
      flush();
    });
    s.on("error", (e) => {
      failure = e;
      flush();
    });
    s.on("timeout", () => {
      failure = new Error("SMTP timeout");
      s.destroy();
      flush();
    });
  };
  const flush = () => {
    if (!waiting) return;
    if (failure) {
      const w = waiting;
      waiting = null;
      w("");
      return;
    }
    // a complete reply ends with a line "ddd text\r\n" (space after the code)
    const lines = buffer.split("\r\n");
    for (let i = 0; i < lines.length - 1; i++) {
      if (/^\d{3} /.test(lines[i])) {
        const reply = lines.slice(0, i + 1).join("\n");
        buffer = lines.slice(i + 1).join("\r\n");
        const w = waiting;
        waiting = null;
        w(reply);
        return;
      }
    }
  };
  const read = () =>
    new Promise<string>((resolve, reject) => {
      waiting = (r) => (failure ? reject(failure) : resolve(r));
      flush();
    });
  const cmd = async (line: string | null, expect: number[]) => {
    if (line !== null) socket.write(line + "\r\n");
    const reply = await read();
    const code = Number(reply.slice(0, 3));
    if (!expect.includes(code)) throw new Error(`SMTP ${line?.split(" ")[0] ?? "greeting"} failed: ${reply.slice(0, 200)}`);
    return reply;
  };

  attach(socket);
  try {
    await cmd(null, [220]);
    let ehlo = await cmd("EHLO propertyos", [250]);
    if (!secure && /STARTTLS/i.test(ehlo)) {
      await cmd("STARTTLS", [220]);
      socket.removeAllListeners("data");
      socket = tls.connect({ socket, servername: host });
      attach(socket);
      await new Promise<void>((res, rej) => {
        socket.once("secureConnect", () => res());
        socket.once("error", rej);
      });
      ehlo = await cmd("EHLO propertyos", [250]);
    }
    if (url.username) {
      const user = decodeURIComponent(url.username);
      const pass = decodeURIComponent(url.password);
      await cmd(`AUTH PLAIN ${Buffer.from(`\0${user}\0${pass}`).toString("base64")}`, [235]);
    }
    await cmd(`MAIL FROM:<${envelopeFrom}>`, [250]);
    await cmd(`RCPT TO:<${to}>`, [250, 251]);
    await cmd("DATA", [354]);
    await cmd(buildMime(from, to, subject, body) + "\r\n.", [250]);
    socket.write("QUIT\r\n");
  } finally {
    socket.end();
  }
}

// ---------- Orchestration ----------

export type SendRequest = {
  orgId: string;
  propertyId: string | null;
  propertyName: string;
  channels: Channel[];
  recipients: Recipient[];
  subject: string;
  body: string;
};

/**
 * Create one Message row per recipient and channel, then dispatch it and record the outcome.
 * People without an address for a channel get a FAILED row explaining why, so nobody is silently skipped.
 */
export async function sendMessages(req: SendRequest) {
  const results = { sent: 0, failed: 0, log: false };
  for (const r of req.recipients) {
    const vars = varsFor(r, req.propertyName);
    const subject = renderTemplate(req.subject, vars);
    const body = renderTemplate(req.body, vars);
    for (const channel of req.channels) {
      const to = addressFor(r, channel);
      if (!to) {
        await db.message.create({
          data: { orgId: req.orgId, propertyId: req.propertyId, partyId: r.id, channel, to: "-", subject: channel === "EMAIL" ? subject : null, body, status: "FAILED", error: `No ${channel === "EMAIL" ? "email address" : channel === "SMS" ? "mobile number" : "WhatsApp number"} on file` },
        });
        results.failed++;
        continue;
      }
      const msg = await db.message.create({
        data: { orgId: req.orgId, propertyId: req.propertyId, partyId: r.id, channel, to, subject: channel === "EMAIL" ? subject : null, body, status: "QUEUED" },
      });
      const out = await dispatch({ channel, to, subject, body, recipientName: r.name, propertyName: req.propertyName });
      if (out.mode === "log") results.log = true;
      await db.message.update({
        where: { id: msg.id },
        data: out.ok ? { status: "SENT", sentAt: new Date(), error: out.mode === "log" ? "Log mode: not delivered (no provider configured)" : null } : { status: "FAILED", error: out.error?.slice(0, 500) },
      });
      if (out.ok) results.sent++;
      else results.failed++;
    }
  }
  return results;
}

/** Load the unit rows, trustees and property kind needed by selectRecipients. */
export async function loadAudienceData(propertyId: string) {
  const property = await db.property.findUniqueOrThrow({ where: { id: propertyId } });
  const contact = { select: { id: true, name: true, email: true, phone: true, whatsapp: true } } as const;
  const [units, balances, trustees] = await Promise.all([
    db.unit.findMany({
      where: { propertyId },
      orderBy: [{ sectionNumber: "asc" }, { label: "asc" }],
      include: {
        ownerships: { where: { endDate: null }, orderBy: { startDate: "desc" }, take: 1, include: { party: contact } },
        leases: { where: { status: { in: ["ACTIVE", "NOTICE"] } }, orderBy: { startDate: "desc" }, take: 1, include: { tenant: contact } },
      },
    }),
    db.journalLine.groupBy({ by: ["unitId"], _sum: { amountCents: true }, where: { unitId: { not: null }, account: { propertyId, subtype: "DEBTORS" } } }),
    db.trustee.findMany({ where: { propertyId, endDate: null }, include: { party: contact } }),
  ]);
  const bal = new Map(balances.map((b) => [b.unitId!, b._sum.amountCents ?? 0]));
  const rows: UnitRow[] = units.map((u) => ({
    unitId: u.id,
    label: u.label,
    reference: u.paymentReference,
    balanceCents: bal.get(u.id) ?? 0,
    owner: u.ownerships[0]?.party ?? null,
    tenant: u.leases[0]?.tenant ?? null,
  }));
  const rental = property.kind === "RENTAL_RESIDENTIAL" || property.kind === "RENTAL_COMMERCIAL";
  return { property, rental, units: rows, trustees: trustees.map((t) => t.party) };
}
