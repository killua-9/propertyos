/* Demo data: a Windhoek managing agency with schemes, an HOA and rentals.
 * Run: npm run db:seed  (wipes and recreates all data) */
import bcrypt from "bcryptjs";
import { db } from "../src/lib/db";
import { ensureChart, accountBySubtype, postEntry } from "../src/lib/ledger";
import { runLevyBilling, runRentBilling, runInterest, receiptPayment } from "../src/lib/billing";
import { generateComplianceCalendar } from "../src/lib/compliance";

let seed = 42;
const rand = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
const pick = <T,>(a: T[]) => a[Math.floor(rand() * a.length)];

const FIRST = ["Ndapewa", "Johannes", "Selma", "Petrus", "Anna", "Hendrik", "Martha", "Tjiuai", "Elina", "Werner", "Ilse", "Frans", "Saara", "Kaarina", "Dirk", "Hilma", "Gideon", "Monika", "Tuli", "Rachel"];
const LAST = ["Shikongo", "van Wyk", "Nghipondoka", "Muller", "Kandjii", "Amupolo", "Botha", "Hamutenya", "Schmidt", "Iipinge", "Kazondu", "Fourie", "Nakale", "Pretorius", "Shilongo", "Gariseb", "Steenkamp", "Haufiku"];
const name = () => `${pick(FIRST)} ${pick(LAST)}`;
const phone = () => `+26481${Math.floor(1000000 + rand() * 8999999)}`;

const d = (s: string) => new Date(s + "T08:00:00Z");
const months = (from: string, to: string) => {
  const out: string[] = [];
  let [y, m] = from.split("-").map(Number);
  const [ty, tm] = to.split("-").map(Number);
  while (y < ty || (y === ty && m <= tm)) {
    out.push(`${y}-${String(m).padStart(2, "0")}`);
    m++;
    if (m > 12) {
      m = 1;
      y++;
    }
  }
  return out;
};

async function wipe() {
  const tables = await db.$queryRaw<{ tablename: string }[]>`SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename <> '_prisma_migrations'`;
  if (tables.length) await db.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(", ")} CASCADE`);
}

async function main() {
  await wipe();
  const pw = await bcrypt.hash("demo1234", 10);

  const org = await db.organization.create({
    data: { name: "Demo Property Management (Pty) Ltd", email: "info@demo.na", phone: "+26461123456", address: "Independence Ave, Windhoek", vatNumber: "1234567-01-5" },
  });
  const agent = await db.user.create({ data: { email: "agent@demo.na", name: "Ndeshi Amukoto", passwordHash: pw, memberships: { create: { orgId: org.id, role: "AGENT_ADMIN" } } } });
  await db.user.create({ data: { email: "bookkeeper@demo.na", name: "Jan Coetzee", passwordHash: pw, memberships: { create: { orgId: org.id, role: "BOOKKEEPER" } } } });
  const trusteeUser = await db.user.create({ data: { email: "trustee@demo.na", name: "Maria Shikongo", passwordHash: pw } });
  const trustee2User = await db.user.create({ data: { email: "trustee2@demo.na", name: "Werner Muller", passwordHash: pw } });
  const ownerUser = await db.user.create({ data: { email: "owner@demo.na", name: "Petrus Iipinge", passwordHash: pw } });
  const tenantUser = await db.user.create({ data: { email: "tenant@demo.na", name: "Selma Nakale", passwordHash: pw } });

  // Suppliers
  const suppliers = await Promise.all(
    [
      ["Khomas Plumbing CC", "PLUMBING"],
      ["Sparks Electrical Namibia", "ELECTRICAL"],
      ["Green Acacia Gardens", "GARDEN"],
      ["Eagle Eye Security Services", "SECURITY"],
      ["City of Windhoek", "MUNICIPAL"],
      ["Namib Insurance Brokers", "INSURANCE"],
      ["Desert Roofing & Waterproofing", "ROOF"],
      ["Kalahari Auditors Inc.", "AUDIT"],
    ].map(([n, c]) =>
      db.party.create({ data: { orgId: org.id, type: "COMPANY", name: n, isSupplier: true, supplierCategory: c, email: `accounts@${n.split(" ")[0].toLowerCase()}.na`, phone: phone(), bankName: pick(["Bank Windhoek", "FNB Namibia", "Standard Bank Namibia", "Nedbank Namibia"]), bankAccount: String(Math.floor(1e10 + rand() * 9e10)) } }),
    ),
  );
  const sup = (cat: string) => suppliers.find((s) => s.supplierCategory === cat)!;

  // ---------- 1. Sectional title scheme ----------
  const kwv = await db.property.create({
    data: { orgId: org.id, kind: "SECTIONAL_TITLE", name: "Klein Windhoek Villas", code: "KWV", town: "Windhoek", address: "14 Nelson Mandela Ave, Klein Windhoek", schemeNumber: "SS 112/2011", bankName: "Bank Windhoek", bankAccount: "8012345678", arrearsInterestRateBp: 1500 },
  });
  await ensureChart(kwv.id);
  const pqs = [7.8, 7.8, 9.1, 9.1, 8.2, 8.2, 8.2, 8.2, 7.4, 7.4, 9.3, 9.3];
  const kwvUnits = [];
  for (let i = 0; i < 12; i++) {
    const isOwnerDemo = i === 2;
    const isTrustee1 = i === 0;
    const isTrustee2 = i === 4;
    const partyName = isOwnerDemo ? ownerUser.name : isTrustee1 ? trusteeUser.name : isTrustee2 ? trustee2User.name : name();
    const party = await db.party.create({
      data: {
        orgId: org.id,
        name: partyName,
        email: isOwnerDemo ? ownerUser.email : isTrustee1 ? trusteeUser.email : isTrustee2 ? trustee2User.email : `${partyName.split(" ")[0].toLowerCase()}${i}@mail.na`,
        phone: phone(),
        whatsapp: phone(),
        userId: isOwnerDemo ? ownerUser.id : isTrustee1 ? trusteeUser.id : isTrustee2 ? trustee2User.id : null,
      },
    });
    const unit = await db.unit.create({
      data: { propertyId: kwv.id, label: `Unit ${i + 1}`, sectionNumber: i + 1, participationQuota: pqs[i], sizeSqm: Math.round(pqs[i] * 14), bedrooms: pqs[i] > 8.5 ? 3 : 2, paymentReference: `KWV${String(i + 1).padStart(3, "0")}`, status: "OCCUPIED" },
    });
    await db.ownership.create({ data: { unitId: unit.id, partyId: party.id, startDate: d("2019-03-01"), transferStatus: i === 9 ? "Transfer lodged at Deeds Office" : null } });
    if (isTrustee1) await db.trustee.create({ data: { propertyId: kwv.id, partyId: party.id, role: "CHAIRPERSON", startDate: d("2026-06-15") } });
    if (isTrustee2) await db.trustee.create({ data: { propertyId: kwv.id, partyId: party.id, role: "TRUSTEE", startDate: d("2026-06-15") } });
    kwvUnits.push(unit);
  }
  // Budget FY ending Feb 2027
  const accs = await db.ledgerAccount.findMany({ where: { propertyId: kwv.id } });
  const acc = (code: string) => accs.find((a) => a.code === code)!;
  await db.budget.create({
    data: {
      propertyId: kwv.id,
      year: 2027,
      status: "APPROVED",
      approvedAt: d("2026-06-15"),
      lines: {
        create: [
          { accountId: acc("4000").id, annualCents: 54_000_000 },
          { accountId: acc("4010").id, annualCents: 6_000_000 },
          { accountId: acc("6000").id, annualCents: 9_600_000 },
          { accountId: acc("6100").id, annualCents: 9_000_000 },
          { accountId: acc("6200").id, annualCents: 7_200_000 },
          { accountId: acc("6300").id, annualCents: 8_400_000 },
          { accountId: acc("6400").id, annualCents: 12_000_000 },
          { accountId: acc("6500").id, annualCents: 4_800_000 },
          { accountId: acc("6600").id, annualCents: 1_800_000 },
          { accountId: acc("6700").id, annualCents: 600_000 },
          { accountId: acc("6800").id, annualCents: 600_000 },
        ],
      },
    },
  });
  // Opening balances 1 Mar 2026
  const bank = await accountBySubtype(kwv.id, "BANK");
  const reserveBank = await accountBySubtype(kwv.id, "RESERVE_BANK");
  await postEntry({
    propertyId: kwv.id,
    date: d("2026-03-01"),
    description: "Opening balances",
    source: "OPENING_BALANCE",
    lines: [
      { accountId: bank.id, amountCents: 18_540_000 },
      { accountId: reserveBank.id, amountCents: 32_000_000 },
      { accountId: acc("3100").id, amountCents: -32_000_000 },
      { accountId: acc("3000").id, amountCents: -18_540_000 },
    ],
  });
  // Bill levies Mar-Nov 2026, payments with a few defaulters
  const defaulters = new Set([6, 10]);
  for (const period of months("2026-03", "2026-11")) {
    await runLevyBilling(kwv.id, period, agent.id);
    for (let i = 0; i < kwvUnits.length; i++) {
      const u = kwvUnits[i];
      const levy = await db.journalLine.aggregate({ _sum: { amountCents: true }, where: { unitId: u.id, entry: { billingRun: { period, kind: "LEVY", propertyId: kwv.id } } } });
      const amt = levy._sum.amountCents ?? 0;
      if (defaulters.has(i) && period >= "2026-07") continue; // stopped paying in July
      if (period === "2026-11" && i === 8) continue; // late this month, will show as unmatched bank line
      await receiptPayment({ propertyId: kwv.id, unitId: u.id, amountCents: amt, date: new Date(`${period}-0${3 + Math.floor(rand() * 5)}T10:00:00Z`), reference: u.paymentReference, description: `EFT ${u.paymentReference}` });
    }
    if (period >= "2026-08") await runInterest(kwv.id, period, agent.id);
    // monthly expenses paid
    const [y, m] = period.split("-");
    for (const [code, amt, s] of [["6400", 1_000_000, "SECURITY"], ["6500", 400_000, "GARDEN"], ["6200", 520_000 + Math.floor(rand() * 150_000), "MUNICIPAL"], ["6000", 800_000, null]] as const) {
      await postEntry({
        propertyId: kwv.id,
        date: new Date(Date.UTC(Number(y), Number(m) - 1, 25)),
        description: s ? `${sup(s).name} ${period}` : `Management fee ${period}`,
        source: "SUPPLIER_PAYMENT",
        lines: [
          { accountId: acc(code).id, amountCents: amt },
          { accountId: bank.id, amountCents: -amt },
        ],
      });
    }
    // reserve contribution transferred to investment
    await postEntry({
      propertyId: kwv.id,
      date: new Date(Date.UTC(Number(y), Number(m) - 1, 26)),
      description: `Reserve fund transfer ${period}`,
      source: "MANUAL",
      lines: [
        { accountId: reserveBank.id, amountCents: 500_000 },
        { accountId: bank.id, amountCents: -500_000 },
      ],
    });
  }
  // Unmatched bank lines from a December statement import
  const imp = await db.bankStatementImport.create({ data: { propertyId: kwv.id, fileName: "BW_statement_2026-11.csv", format: "CSV", lineCount: 3 } });
  const u9levy = await db.journalLine.aggregate({ _sum: { amountCents: true }, where: { unitId: kwvUnits[8].id, entry: { billingRun: { period: "2026-11", kind: "LEVY", propertyId: kwv.id } } } });
  await db.bankTransaction.createMany({
    data: [
      { propertyId: kwv.id, importId: imp.id, date: d("2026-11-28"), description: "FNB CREDIT KWV009 LEVY", reference: "KWV009", amountCents: u9levy._sum.amountCents ?? 0, status: "UNMATCHED", fingerprint: "seed-1" },
      { propertyId: kwv.id, importId: imp.id, date: d("2026-11-29"), description: "CASH DEPOSIT UNIT 7 KWV", reference: "UNIT7", amountCents: 1_500_000, status: "UNMATCHED", fingerprint: "seed-2" },
      { propertyId: kwv.id, importId: imp.id, date: d("2026-11-30"), description: "BANK CHARGES", reference: null, amountCents: -18_750, status: "UNMATCHED", fingerprint: "seed-3" },
    ],
  });
  // Supplier invoices awaiting approval
  await db.supplierInvoice.create({ data: { propertyId: kwv.id, supplierPartyId: sup("ROOF").id, number: "DRW-2291", invoiceDate: d("2026-11-20"), dueDate: d("2026-12-20"), amountCents: 4_830_000, vatCents: 630_000, expenseAccountId: acc("6100").id, description: "Waterproofing of Block B roof before rainy season" } });
  const plumbInv = await db.supplierInvoice.create({ data: { propertyId: kwv.id, supplierPartyId: sup("PLUMBING").id, number: "KP-1187", invoiceDate: d("2026-11-24"), dueDate: d("2026-12-10"), amountCents: 368_000, vatCents: 48_000, expenseAccountId: acc("6100").id, description: "Burst geyser pipe, Unit 5 common wall" } });
  await db.invoiceApproval.create({ data: { invoiceId: plumbInv.id, userId: trustee2User.id, decision: "APPROVE", comment: "Emergency repair, approved." } });
  // Work orders
  await db.workOrder.createMany({
    data: [
      { propertyId: kwv.id, title: "Gate motor slow to open", category: "SECURITY", priority: "HIGH", status: "QUOTING", contractorId: sup("ELECTRICAL").id, estimateCents: 650_000 },
      { propertyId: kwv.id, unitId: kwvUnits[4].id, title: "Damp on common wall between Units 5 and 6", category: "PLUMBING", priority: "NORMAL", status: "IN_PROGRESS", contractorId: sup("PLUMBING").id },
      { propertyId: kwv.id, title: "Irrigation timer replacement", category: "GARDEN", priority: "LOW", status: "DONE", completedAt: d("2026-10-12"), contractorId: sup("GARDEN").id, estimateCents: 120_000 },
      { propertyId: kwv.id, title: "Roof waterproofing Block B", category: "ROOF", priority: "HIGH", status: "APPROVED", contractorId: sup("ROOF").id, estimateCents: 4_830_000 },
    ],
  });
  await db.penalty.create({ data: { propertyId: kwv.id, unitId: kwvUnits[7].id, rule: "Conduct Rule 7: noise after 22:00", description: "Loud party on 14 November reported by three neighbours", amountCents: 0, status: "WARNING" } });
  await db.penalty.create({ data: { propertyId: kwv.id, unitId: kwvUnits[10].id, rule: "Conduct Rule 12: parking in visitors' bays", description: "Repeated parking in visitor bay V3", amountCents: 50_000, status: "ISSUED" } });
  // AGM held + upcoming trustee meeting
  const agm = await db.meeting.create({
    data: { propertyId: kwv.id, type: "AGM", title: "Annual General Meeting 2026", scheduledAt: d("2026-06-15"), location: "Clubhouse, Klein Windhoek Villas", status: "CLOSED", noticeSentAt: d("2026-05-28"), minutes: "Quorum present (68.2% of participation quotas). Budget for FY2027 approved. Kalahari Auditors appointed. Trustees elected: M. Shikongo (chair), W. Muller.", minutesApprovedAt: d("2026-07-01") },
  });
  await db.resolution.createMany({
    data: [
      { meetingId: agm.id, order: 1, title: "Approve the budget for the year ending 28 February 2027", status: "PASSED" },
      { meetingId: agm.id, order: 2, title: "Appoint Kalahari Auditors Inc. as auditors", status: "PASSED" },
    ],
  });
  await db.meeting.create({ data: { propertyId: kwv.id, type: "SGM", title: "Special meeting: roof waterproofing special levy", scheduledAt: d("2026-12-15"), location: "Clubhouse and online", onlineUrl: "https://meet.example.com/kwv-sgm", status: "DRAFT" } });
  await generateComplianceCalendar(kwv.id, d("2026-12-01"));
  for (const code of ["BUDGET_DRAFT", "FIN_STATEMENTS", "AGM_NOTICE", "AGM_HELD", "AUDITOR_APPOINTED", "MINUTES_CIRCULATED", "INSURANCE_REVIEW"]) {
    await db.complianceItem.updateMany({ where: { propertyId: kwv.id, code }, data: { status: "DONE", completedAt: d("2026-07-01") } });
  }
  await db.complianceItem.updateMany({ where: { propertyId: kwv.id, code: "TRUST_RECON_REVIEW" }, data: { status: "OVERDUE" } });
  await db.document.createMany({
    data: [
      { orgId: org.id, propertyId: kwv.id, name: "Conduct rules (2024).pdf", category: "RULES", storageKey: "demo/kwv/conduct-rules.pdf", visibleToOwners: true },
      { orgId: org.id, propertyId: kwv.id, name: "AGM minutes 15 June 2026.pdf", category: "MINUTES", storageKey: "demo/kwv/agm-2026-minutes.pdf", visibleToOwners: true },
      { orgId: org.id, propertyId: kwv.id, name: "Audited financial statements FY2026.pdf", category: "FINANCIALS", storageKey: "demo/kwv/afs-2026.pdf", visibleToOwners: true },
      { orgId: org.id, propertyId: kwv.id, name: "Insurance schedule 2026-27.pdf", category: "INSURANCE", storageKey: "demo/kwv/insurance.pdf", visibleToOwners: true },
    ],
  });

  // ---------- 2. HOA ----------
  const hoa = await db.property.create({ data: { orgId: org.id, kind: "HOA", name: "Eros Park Estate HOA", code: "EPE", town: "Windhoek", address: "Eros Park", bankName: "FNB Namibia", bankAccount: "62012345678" } });
  await ensureChart(hoa.id);
  const hoaAccs = await db.ledgerAccount.findMany({ where: { propertyId: hoa.id } });
  const hoaUnits = [];
  for (let i = 0; i < 20; i++) {
    const p = await db.party.create({ data: { orgId: org.id, name: name(), phone: phone(), email: `owner.epe${i}@mail.na` } });
    const u = await db.unit.create({ data: { propertyId: hoa.id, label: `Erf ${4401 + i}`, participationQuota: 5, sizeSqm: 600 + Math.round(rand() * 400), paymentReference: `EPE${String(i + 1).padStart(3, "0")}` } });
    await db.ownership.create({ data: { unitId: u.id, partyId: p.id, startDate: d("2020-01-01") } });
    if (i < 3) await db.trustee.create({ data: { propertyId: hoa.id, partyId: p.id, role: i === 0 ? "CHAIRPERSON" : "TRUSTEE" } });
    hoaUnits.push(u);
  }
  await db.budget.create({ data: { propertyId: hoa.id, year: 2027, status: "APPROVED", approvedAt: d("2026-05-20"), lines: { create: [{ accountId: hoaAccs.find((a) => a.code === "4000")!.id, annualCents: 43_200_000 }, { accountId: hoaAccs.find((a) => a.code === "6400")!.id, annualCents: 28_800_000 }] } } });
  for (const period of months("2026-09", "2026-11")) {
    await runLevyBilling(hoa.id, period, agent.id);
    for (let i = 0; i < hoaUnits.length; i++) {
      if (i % 7 === 3) continue;
      await receiptPayment({ propertyId: hoa.id, unitId: hoaUnits[i].id, amountCents: 180_000, date: new Date(`${period}-05T10:00:00Z`), reference: hoaUnits[i].paymentReference });
    }
  }
  await generateComplianceCalendar(hoa.id, d("2026-12-01"));

  // ---------- 3. Residential rental ----------
  const landlord = await db.party.create({ data: { orgId: org.id, name: "Ludwigsdorf Investments (Pty) Ltd", type: "COMPANY", email: "owner@ludwigsdorf-inv.na", phone: phone(), bankName: "Standard Bank Namibia", bankAccount: "04123456789" } });
  const ldf = await db.property.create({ data: { orgId: org.id, kind: "RENTAL_RESIDENTIAL", name: "Ludwigsdorf Flats", code: "LDF", town: "Windhoek", address: "22 Schanzen Rd, Ludwigsdorf", landlordPartyId: landlord.id, managementFeeBp: 1000, bankName: "Standard Bank Namibia", bankAccount: "04987654321" } });
  await ensureChart(ldf.id);
  const ldfBank = await accountBySubtype(ldf.id, "BANK");
  const deposits = await accountBySubtype(ldf.id, "DEPOSITS_HELD");
  const rents = [850_000, 920_000, 780_000, 1_150_000, 850_000, 990_000];
  for (let i = 0; i < 6; i++) {
    const u = await db.unit.create({ data: { propertyId: ldf.id, label: `Flat ${i + 1}`, bedrooms: rents[i] > 900_000 ? 2 : 1, sizeSqm: rents[i] > 900_000 ? 72 : 55, paymentReference: `LDF${String(i + 1).padStart(3, "0")}`, marketRentCents: rents[i], status: i === 5 ? "VACANT" : "OCCUPIED" } });
    if (i === 5) {
      const applicant = await db.party.create({ data: { orgId: org.id, name: name(), phone: phone(), email: "applicant@mail.na" } });
      await db.rentalApplication.create({ data: { unitId: u.id, partyId: applicant.id, monthlyIncomeCents: 3_400_000, employer: "Ministry of Health and Social Services", status: "SCREENING", consentGiven: true } });
      continue;
    }
    const isDemoTenant = i === 1;
    const tenant = await db.party.create({ data: { orgId: org.id, name: isDemoTenant ? tenantUser.name : name(), email: isDemoTenant ? tenantUser.email : `tenant.ldf${i}@mail.na`, phone: phone(), whatsapp: phone(), userId: isDemoTenant ? tenantUser.id : null } });
    const lease = await db.lease.create({ data: { unitId: u.id, tenantPartyId: tenant.id, startDate: d(`2026-0${(i % 3) + 4}-01`), endDate: d(`2027-0${(i % 3) + 3}-31`), rentCents: rents[i], depositCents: Math.round(rents[i] / 2), escalationBp: 800, dueDay: 1, status: i === 3 ? "NOTICE" : "ACTIVE", signedAt: d("2026-03-20") } });
    await postEntry({ propertyId: ldf.id, date: lease.startDate, description: `Deposit received ${u.label}`, source: "DEPOSIT", reference: u.paymentReference, lines: [{ accountId: ldfBank.id, amountCents: lease.depositCents }, { accountId: deposits.id, amountCents: -lease.depositCents, partyId: tenant.id, leaseId: lease.id }] });
    await db.inspection.create({ data: { leaseId: lease.id, type: "INGOING", date: lease.startDate, inspector: agent.name, items: [{ room: "Kitchen", item: "Stove", condition: "Good", notes: "" }, { room: "Bathroom", item: "Shower door", condition: "Fair", notes: "Small chip bottom left" }, { room: "Bedroom", item: "Walls", condition: "Good", notes: "Freshly painted" }] } });
  }
  for (const period of months("2026-07", "2026-11")) {
    await runRentBilling(ldf.id, period, agent.id);
    const lines = await db.journalLine.findMany({ where: { amountCents: { gt: 0 }, entry: { billingRun: { propertyId: ldf.id, period, kind: "RENT" } } } });
    for (const l of lines) {
      if (period === "2026-11" && l.unitId && rand() < 0.3) continue;
      await receiptPayment({ propertyId: ldf.id, unitId: l.unitId!, amountCents: l.amountCents, date: new Date(`${period}-02T09:00:00Z`), reference: "rent" });
    }
  }
  await db.workOrder.create({ data: { propertyId: ldf.id, unitId: (await db.unit.findFirstOrThrow({ where: { propertyId: ldf.id, label: "Flat 2" } })).id, title: "Kitchen tap leaking", category: "PLUMBING", priority: "NORMAL", status: "OPEN", reportedById: (await db.party.findFirstOrThrow({ where: { userId: tenantUser.id } })).id } });

  // ---------- 4. Commercial ----------
  const mrs = await db.property.create({ data: { orgId: org.id, kind: "RENTAL_COMMERCIAL", name: "Maerua Corner Shops", code: "MCS", town: "Windhoek", landlordPartyId: landlord.id, vatRegistered: true } });
  await ensureChart(mrs.id);
  for (let i = 0; i < 3; i++) {
    const u = await db.unit.create({ data: { propertyId: mrs.id, label: `Shop ${i + 1}`, sizeSqm: 80 + i * 40, paymentReference: `MCS${String(i + 1).padStart(3, "0")}` } });
    const t = await db.party.create({ data: { orgId: org.id, type: "COMPANY", name: ["Oshana Pharmacy", "Kapana Coffee Co.", "Swakop Surf Supplies"][i], email: `shop${i}@biz.na`, phone: phone() } });
    await db.lease.create({ data: { unitId: u.id, tenantPartyId: t.id, startDate: d("2025-09-01"), endDate: d("2028-08-31"), rentCents: 1_800_000 + i * 600_000, depositCents: 3_600_000, escalationBp: 700, status: "ACTIVE", signedAt: d("2025-08-15") } });
  }
  await runRentBilling(mrs.id, "2026-11", agent.id);

  // Messages log
  await db.message.createMany({
    data: [
      { orgId: org.id, propertyId: kwv.id, channel: "EMAIL", to: "all owners", subject: "November levy statements", body: "Your November statement is attached.", status: "SENT", sentAt: d("2026-11-02") },
      { orgId: org.id, propertyId: kwv.id, channel: "SMS", to: "+264811234567", body: "KWV: your levy account is in arrears. Please pay using reference KWV007.", status: "SENT", sentAt: d("2026-11-10") },
    ],
  });
  console.log("Seeded demo data. Logins: agent@demo.na, trustee@demo.na, owner@demo.na, tenant@demo.na / demo1234");
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => db.$disconnect());
