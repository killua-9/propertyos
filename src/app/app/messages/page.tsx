import Link from "next/link";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { audit, requireStaff } from "@/lib/auth";
import {
  addressFor,
  AUDIENCE_LABEL,
  AUDIENCES,
  channelMode,
  CHANNELS,
  isChannel,
  isTemplateKey,
  loadAudienceData,
  MERGE_FIELDS,
  renderTemplate,
  selectRecipients,
  sendMessages,
  TEMPLATES,
  unfilledFields,
  varsFor,
  type Audience,
  type Channel,
  type Contact,
  type Recipient,
} from "@/lib/messaging";
import { STATUS_LABEL, isStatus } from "@/lib/maintenance";
import { Badge, Button, Card, Field, fmtDate, inputClass, Notice, PageHeader, StatusBadge, Table, Td } from "@/components/ui";
import { errorMessage, Flash, flashUrl } from "@/components/operations-ui";

type Compose = { propertyId: string | null; audience: Audience; partyId: string | null; channels: Channel[]; subject: string; body: string };

/** Resolve recipients for a compose request, scoped to the staff member's organisation. */
async function resolve(orgId: string, c: Compose) {
  let propertyName = (await db.organization.findUniqueOrThrow({ where: { id: orgId } })).name;
  let data: Awaited<ReturnType<typeof loadAudienceData>> | null = null;
  if (c.propertyId) {
    const p = await db.property.findFirst({ where: { id: c.propertyId, orgId } });
    if (!p) throw new Error("Unknown property");
    data = await loadAudienceData(p.id);
    propertyName = p.name;
  }
  let party: Contact | null = null;
  if (c.audience === "PARTY") {
    party = c.partyId ? await db.party.findFirst({ where: { id: c.partyId, orgId }, select: { id: true, name: true, email: true, phone: true, whatsapp: true } }) : null;
  }
  if (!data && c.audience !== "PARTY") return { propertyName, recipients: [] as Recipient[] };
  const recipients = selectRecipients({ audience: c.audience, units: data?.units ?? [], rental: data?.rental ?? false, trustees: data?.trustees ?? [], party });
  return { propertyName, recipients };
}

function readCompose(get: (k: string) => string | undefined, getAll: (k: string) => string[]): Compose {
  const audience = (AUDIENCES as readonly string[]).includes(get("audience") ?? "") ? (get("audience") as Audience) : "OWNERS";
  const channels = getAll("channel").filter(isChannel);
  return {
    propertyId: get("property") || null,
    audience,
    partyId: get("party") || null,
    channels: channels.length ? channels : ["EMAIL"],
    subject: get("subject") ?? "",
    body: get("body") ?? "",
  };
}

async function send(formData: FormData) {
  "use server";
  const v = await requireStaff();
  const c = readCompose(
    (k) => (formData.get(k) as string | null) ?? undefined,
    (k) => formData.getAll(k).map(String),
  );
  const back = `/app/messages?property=${c.propertyId ?? ""}&audience=${c.audience}&party=${c.partyId ?? ""}`;
  let error: string | null = null;
  let ok = "";
  try {
    if (!c.body.trim()) throw new Error("Write a message first");
    if (c.audience !== "PARTY" && !c.propertyId) throw new Error("Choose a property for this audience");
    const { propertyName, recipients } = await resolve(v.staff.orgId, c);
    if (recipients.length === 0) throw new Error("Nobody matches this audience");
    if (recipients.length > 500) throw new Error("More than 500 recipients. Split the send by property.");
    const r = await sendMessages({ orgId: v.staff.orgId, propertyId: c.propertyId, propertyName, channels: c.channels, recipients, subject: c.subject, body: c.body });
    await audit(v.staff.orgId, v.user.id, "message.send", "Message", undefined, { propertyId: c.propertyId, audience: c.audience, channels: c.channels, recipients: recipients.length, ...r });
    ok = `${r.sent} message${r.sent === 1 ? "" : "s"} sent${r.failed ? `, ${r.failed} could not be sent (see the log)` : ""}.${r.log ? " Log mode: no provider is configured, so nothing left the system." : ""}`;
  } catch (e) {
    error = errorMessage(e);
  }
  revalidatePath("/app/messages");
  redirect(error ? flashUrl(back, "error", error) : flashUrl("/app/messages?sent=1", "ok", ok) + "#log");
}

type SP = Promise<Record<string, string | string[] | undefined>>;

export default async function MessagesPage({ searchParams }: { searchParams: SP }) {
  const v = await requireStaff();
  const sp = await searchParams;
  const one = (k: string) => (Array.isArray(sp[k]) ? (sp[k] as string[])[0] : (sp[k] as string | undefined));
  const all = (k: string) => (Array.isArray(sp[k]) ? (sp[k] as string[]) : sp[k] ? [sp[k] as string] : []);

  const properties = await db.property.findMany({ where: { orgId: v.staff.orgId }, orderBy: { name: "asc" }, select: { id: true, name: true, kind: true } });
  const templateKey = isTemplateKey(one("template") ?? "") ? (one("template") as keyof typeof TEMPLATES) : "general";
  const template = TEMPLATES[templateKey];
  const loadTemplate = one("load") === "1" || (one("subject") === undefined && one("body") === undefined);

  const propertyParam = one("property");
  const propertyId = properties.some((p) => p.id === propertyParam) ? propertyParam! : null;
  const partyId = one("party") || null;
  const audienceParam = one("audience");
  const audience: Audience = (AUDIENCES as readonly string[]).includes(audienceParam ?? "") ? (audienceParam as Audience) : partyId ? "PARTY" : template.defaultAudience;

  let subject = loadTemplate ? template.subject : (one("subject") ?? "");
  let body = loadTemplate ? template.body : (one("body") ?? "");
  // maintenance update prefilled from a work order
  const woId = one("workOrder");
  if (woId && loadTemplate && templateKey === "maintenance") {
    const wo = await db.workOrder.findFirst({ where: { id: woId, property: { orgId: v.staff.orgId } }, include: { unit: true, contractor: true } });
    if (wo) {
      subject = `{property}: update on "${wo.title}"`;
      body = `Dear {name},\n\nAn update on "${wo.title}"${wo.unit ? ` (${wo.unit.label})` : ""}: the job is now ${(isStatus(wo.status) ? STATUS_LABEL[wo.status] : wo.status).toLowerCase()}${wo.contractor ? ` with ${wo.contractor.name}` : ""}.\n\n[Add dates and any access needed]\n\nKind regards,\nThe managing agent`;
    }
  }

  const channels = all("channel").filter(isChannel);
  const compose: Compose = { propertyId, audience, partyId, channels: channels.length ? channels : ["EMAIL"], subject, body };
  const wantPreview = one("preview") === "1" || Boolean(propertyId) || audience === "PARTY";

  let preview: { propertyName: string; recipients: Recipient[] } | null = null;
  let previewError: string | null = null;
  if (wantPreview) {
    try {
      if (audience !== "PARTY" && !propertyId) throw new Error("Choose a property to see who will receive this.");
      preview = await resolve(v.staff.orgId, compose);
    } catch (e) {
      previewError = errorMessage(e);
    }
  }

  const parties = await db.party.findMany({
    where: {
      orgId: v.staff.orgId,
      ...(propertyId
        ? {
            OR: [
              { ownerships: { some: { endDate: null, unit: { propertyId } } } },
              { leases: { some: { status: { in: ["ACTIVE", "NOTICE"] }, unit: { propertyId } } } },
              { trusteeships: { some: { endDate: null, propertyId } } },
              { workOrdersAssigned: { some: { propertyId } } },
              { landlordOf: { some: { id: propertyId } } },
              ...(partyId ? [{ id: partyId }] : []),
            ],
          }
        : {}),
    },
    orderBy: { name: "asc" },
    select: { id: true, name: true },
    take: 500,
  });

  const logStatus = one("status");
  const logProperty = one("logProperty");
  const log = await db.message.findMany({
    where: {
      orgId: v.staff.orgId,
      ...(logStatus && ["QUEUED", "SENT", "FAILED"].includes(logStatus) ? { status: logStatus } : {}),
      ...(logProperty && properties.some((p) => p.id === logProperty) ? { propertyId: logProperty } : {}),
    },
    include: { party: { select: { id: true, name: true } }, property: { select: { name: true } } },
    orderBy: { createdAt: "desc" },
    take: 100,
  });

  const recipients = preview?.recipients ?? [];
  const reach = compose.channels.map((ch) => ({ ch, missing: recipients.filter((r) => !addressFor(r, ch)).length }));
  const sample = recipients.slice(0, 3);
  const unfilled = sample.length ? unfilledFields(renderTemplate(body, varsFor(sample[0], preview!.propertyName))) : [];
  const logModes = CHANNELS.filter((c) => channelMode(c) === "log");

  return (
    <div>
      <PageHeader title="Messages" subtitle="Send notices and reminders by email, SMS or WhatsApp, personalised for each person." />
      <Flash sp={{ ok: one("ok"), error: one("error") }} />
      {logModes.length > 0 && (
        <div className="mb-4">
          <Notice>
            Log mode for {logModes.map((c) => c.toLowerCase()).join(", ")}: messages are recorded as sent but not delivered until a provider is configured (SMTP_URL, BULKSMS_TOKEN, WHATSAPP_TOKEN + WHATSAPP_PHONE_ID).
          </Notice>
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-5">
        <Card title="Compose" className="lg:col-span-3">
          <form method="get" action="/app/messages" className="space-y-4">
            <input type="hidden" name="preview" value="1" />
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Property">
                <select name="property" defaultValue={propertyId ?? ""} className={inputClass}>
                  <option value="">None (single person only)</option>
                  {properties.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Send to">
                <select name="audience" defaultValue={audience} className={inputClass}>
                  {AUDIENCES.map((a) => (
                    <option key={a} value={a}>
                      {AUDIENCE_LABEL[a]}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Person (when sending to one person)">
                <select name="party" defaultValue={partyId ?? ""} className={inputClass}>
                  <option value="">Choose</option>
                  {parties.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Template">
                <div className="flex gap-2">
                  <select name="template" defaultValue={templateKey} className={inputClass}>
                    {Object.entries(TEMPLATES).map(([k, t]) => (
                      <option key={k} value={k}>
                        {t.label}
                      </option>
                    ))}
                  </select>
                  <Button type="submit" name="load" value="1" variant="secondary" className="whitespace-nowrap">
                    Load
                  </Button>
                </div>
              </Field>
            </div>
            <fieldset>
              <legend className="mb-1 text-sm font-medium text-neutral-700">Channels</legend>
              <div className="flex flex-wrap gap-4 text-sm">
                {CHANNELS.map((c) => (
                  <label key={c} className="flex items-center gap-2">
                    <input type="checkbox" name="channel" value={c} defaultChecked={compose.channels.includes(c)} />
                    {c === "EMAIL" ? "Email" : c === "SMS" ? "SMS" : "WhatsApp"}
                  </label>
                ))}
              </div>
            </fieldset>
            <Field label="Subject (email)">
              <input name="subject" defaultValue={subject} className={inputClass} />
            </Field>
            <Field label="Message" hint={`Merge fields: ${MERGE_FIELDS.map((f) => `{${f}}`).join(" ")}. Each person gets their own name, units, balance and payment reference.`}>
              <textarea name="body" rows={10} defaultValue={body} className={`${inputClass} font-mono text-sm`} />
            </Field>
            <div className="flex flex-wrap gap-2">
              <Button type="submit" variant="secondary">
                Preview
              </Button>
              <Button type="submit" formAction={send} formMethod="post" disabled={!preview || recipients.length === 0}>
                Send to {recipients.length} {recipients.length === 1 ? "person" : "people"}
              </Button>
            </div>
            <p className="text-xs text-neutral-500">Preview first: the Send button uses exactly what is in this form. WhatsApp messages go out as the approved &quot;propertyos_notice&quot; template.</p>
          </form>
        </Card>

        <Card title="Preview" className="lg:col-span-2">
          {previewError && <Notice tone="amber">{previewError}</Notice>}
          {!preview && !previewError && <p className="text-sm text-neutral-500">Choose a property and audience, then press Preview.</p>}
          {preview && (
            <div className="space-y-4">
              <p className="text-sm">
                <strong>{recipients.length}</strong> {recipients.length === 1 ? "person" : "people"} · {AUDIENCE_LABEL[audience].toLowerCase()} · {preview.propertyName}
              </p>
              {reach.some((r) => r.missing > 0) && (
                <ul className="text-xs text-amber-700">
                  {reach
                    .filter((r) => r.missing > 0)
                    .map((r) => (
                      <li key={r.ch}>
                        {r.missing} {r.missing === 1 ? "has" : "have"} no {r.ch === "EMAIL" ? "email address" : r.ch === "SMS" ? "mobile number" : "WhatsApp number"}: logged as failed.
                      </li>
                    ))}
                </ul>
              )}
              {unfilled.length > 0 && <Notice tone="amber">Unfilled fields: {unfilled.map((f) => `{${f}}`).join(", ")}. Check the text before sending.</Notice>}
              {/\[[^\]]+\]/.test(body) && <Notice tone="amber">The message still has [placeholders] to replace.</Notice>}
              {sample.map((r) => {
                const vars = varsFor(r, preview!.propertyName);
                return (
                  <div key={r.id} className="rounded-lg border border-neutral-200 p-3 text-sm">
                    <div className="mb-1 text-xs text-neutral-500">
                      To {r.name} · {compose.channels.map((ch) => `${ch.toLowerCase()}: ${addressFor(r, ch) ?? "missing"}`).join(" · ")}
                    </div>
                    {compose.channels.includes("EMAIL") && <div className="mb-1 font-medium">{renderTemplate(subject, vars)}</div>}
                    <div className="whitespace-pre-line text-neutral-700">{renderTemplate(body, vars)}</div>
                  </div>
                );
              })}
              {recipients.length > sample.length && (
                <details className="text-sm">
                  <summary className="cursor-pointer text-brand-700">All {recipients.length} recipients</summary>
                  <ul className="mt-2 space-y-1 text-xs">
                    {recipients.map((r) => (
                      <li key={r.id}>
                        {r.name}
                        {r.units.length ? ` · ${r.units.join(", ")}` : ""}
                        {audience === "ARREARS" ? ` · ${varsFor(r, preview!.propertyName).balance}` : ""}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </div>
          )}
        </Card>
      </div>

      <Card title="Message log" className="mt-6">
        <div id="log" />
        <form method="get" action="/app/messages#log" className="mb-4 flex flex-wrap gap-2">
          <select name="logProperty" defaultValue={logProperty ?? ""} className={`${inputClass} w-auto`} aria-label="Property">
            <option value="">All properties</option>
            {properties.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <select name="status" defaultValue={logStatus ?? ""} className={`${inputClass} w-auto`} aria-label="Status">
            <option value="">Any status</option>
            <option value="QUEUED">Queued</option>
            <option value="SENT">Sent</option>
            <option value="FAILED">Failed</option>
          </select>
          <Button type="submit" variant="secondary">
            Filter
          </Button>
        </form>
        <Table head={["When", "To", "Channel", "Message", "Status"]} empty="No messages yet.">
          {log.map((m) => (
            <tr key={m.id}>
              <Td className="whitespace-nowrap text-xs">{fmtDate(m.sentAt ?? m.createdAt)}</Td>
              <Td>
                {m.party ? (
                  <Link href={`/app/parties/${m.party.id}`} className="text-brand-700 hover:underline">
                    {m.party.name}
                  </Link>
                ) : (
                  m.to
                )}
                <div className="text-xs text-neutral-500">
                  {m.party ? m.to : ""}
                  {m.property ? ` · ${m.property.name}` : ""}
                </div>
              </Td>
              <Td>
                <Badge>{m.channel.toLowerCase()}</Badge>
              </Td>
              <Td className="max-w-md">
                <div className="truncate">{m.subject ?? m.body}</div>
                {m.error && <div className={`text-xs ${m.status === "FAILED" ? "text-red-700" : "text-neutral-500"}`}>{m.error}</div>}
              </Td>
              <Td>
                <StatusBadge status={m.status} />
              </Td>
            </tr>
          ))}
        </Table>
      </Card>
    </div>
  );
}
