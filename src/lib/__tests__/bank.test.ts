import { describe, expect, it } from "vitest";
import {
  BankImportError,
  detectDelimiter,
  fingerprintLines,
  isOfx,
  parseBankAmount,
  parseBankDate,
  parseCsv,
  parseCsvStatement,
  parseOfx,
  parseStatement,
} from "../bank-import";
import {
  labelMentioned,
  matchLine,
  reconcile,
  referenceTokens,
  splitReference,
  suggestExpenseAccount,
  surnameOf,
  unitsByReference,
  type MatchUnit,
} from "../bank-match";

const iso = (d: Date | null) => d?.toISOString().slice(0, 10);

// Representative layouts of Namibian bank CSV exports (column names and order as the banks use them;
// the account details are invented).
const BANK_WINDHOEK = `Account Number,8012345678
Statement Period,01/11/2026 - 30/11/2026

Date,Description,Reference,Debit,Credit,Balance
03/11/2026,EFT CREDIT,KWV001 LEVY,,"3,900.00","188,300.00"
05/11/2026,FNB CREDIT KWV009,,,"3 700,00","192,000.00"
25/11/2026,DEBIT ORDER CITY OF WINDHOEK,MUN123,"5,612.40",,"186,387.60"
30/11/2026,SERVICE FEE,,187.50,,"186,200.10"
`;

const FNB_NAMIBIA = `"ACCOUNT TRANSACTION HISTORY"
"Name:","KLEIN WINDHOEK VILLAS BC"
"Account:","62012345678"
Date,Amount,Balance,Description
2026/11/28,3900.00,1500.00,"MAGTAPE CREDIT KWV 009 LEVY NOV"
2026/11/29,-187.50,1312.50,"#MONTHLY ACCOUNT FEE"
2026/11/30,15000.00,16312.50,"CASH DEPOSIT UNIT 7 KWV"
`;

const STANDARD_BANK = `Date;Description;Reference;Amount;Balance
01 Nov 2026;IB PAYMENT FROM;LDF002 RENT;9 200,00;45 200,00
02 Nov 2026;CHEQUE CARD PURCHASE;NAMPOWER PREPAID;-500,00;44 700,00
`;

const NEDBANK = `Transaction Date\tValue Date\tTransaction Description\tAmount\tDr/Cr\tBalance
2026-11-02\t2026-11-02\tINTERNET TRF FROM P IIPINGE\t3900.00\tCR\t50000.00
2026-11-03\t2026-11-03\tACCOUNT FEES\t95.00\tDR\t49905.00
`;

const OFX_SGML = `OFXHEADER:100
DATA:OFXSGML
VERSION:102

<OFX>
<BANKMSGSRSV1><STMTTRNRS><STMTRS>
<CURDEF>NAD
<BANKTRANLIST>
<DTSTART>20261101
<STMTTRN>
<TRNTYPE>CREDIT
<DTPOSTED>20261103120000[+2:CAT]
<TRNAMT>3900.00
<FITID>2026110301
<NAME>KWV003 Iipinge
<MEMO>Levy Nov &amp; arrears
</STMTTRN>
<STMTTRN>
<TRNTYPE>DEBIT
<DTPOSTED>20261130
<TRNAMT>-187.50
<FITID>2026113002
<NAME>BANK CHARGES
</STMTTRN>
</BANKTRANLIST>
<LEDGERBAL>
<BALAMT>186200.10
<DTASOF>20261130
</LEDGERBAL>
</STMTRS></STMTTRNRS></BANKMSGSRSV1>
</OFX>`;

const OFX_XML = `<?xml version="1.0"?><?OFX OFXHEADER="200" VERSION="211"?>
<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST>
<STMTTRN><TRNTYPE>CREDIT</TRNTYPE><DTPOSTED>20261104</DTPOSTED><TRNAMT>1500.00</TRNAMT><FITID>X1</FITID><NAME>EPE004</NAME><REFNUM>ABC</REFNUM></STMTTRN>
</BANKTRANLIST><LEDGERBAL><BALAMT>-25.00</BALAMT><DTASOF>20261130</DTASOF></LEDGERBAL></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;

describe("bank values", () => {
  it("parses day-first and ISO dates", () => {
    expect(iso(parseBankDate("03/11/2026"))).toBe("2026-11-03");
    expect(iso(parseBankDate("3/11/26"))).toBe("2026-11-03");
    expect(iso(parseBankDate("2026-11-03"))).toBe("2026-11-03");
    expect(iso(parseBankDate("2026/11/03"))).toBe("2026-11-03");
    expect(iso(parseBankDate("03.11.2026"))).toBe("2026-11-03");
    expect(iso(parseBankDate("03 Nov 2026"))).toBe("2026-11-03");
    expect(iso(parseBankDate("3-Nov-26"))).toBe("2026-11-03");
    expect(iso(parseBankDate("03 September 2026"))).toBe("2026-09-03");
    expect(iso(parseBankDate("20261103120000[+2:CAT]"))).toBe("2026-11-03");
    expect(iso(parseBankDate("2026-11-03 14:22:01"))).toBe("2026-11-03");
    expect(iso(parseBankDate("11/25/2026"))).toBe("2026-11-25"); // unambiguous month-first
    expect(parseBankDate("31/02/2026")).toBeNull();
    expect(parseBankDate("Opening balance")).toBeNull();
    expect(parseBankDate("")).toBeNull();
  });
  it("returns midday UTC so dates do not shift in Windhoek", () => {
    expect(parseBankDate("2026-11-30")!.toISOString()).toBe("2026-11-30T12:00:00.000Z");
  });
  it("parses amounts with separators, signs and Dr/Cr suffixes", () => {
    expect(parseBankAmount("3,900.00")).toBe(390_000);
    expect(parseBankAmount("3 700,00")).toBe(370_000);
    expect(parseBankAmount("-187.50")).toBe(-18_750);
    expect(parseBankAmount("(18.75)")).toBe(-1_875);
    expect(parseBankAmount("500.00 Dr")).toBe(-50_000);
    expect(parseBankAmount("500.00CR")).toBe(50_000);
    expect(parseBankAmount("+12.5")).toBe(1_250);
    expect(parseBankAmount("N$ 1 000,00")).toBe(100_000);
    expect(parseBankAmount("")).toBeNull();
    expect(parseBankAmount("abc")).toBeNull();
  });
});

describe("CSV tokenising", () => {
  it("handles quotes, doubled quotes and embedded delimiters/newlines", () => {
    expect(parseCsv('a,"b,c","say ""hi""","multi\nline"\n1,2,3,4')).toEqual([
      ["a", "b,c", 'say "hi"', "multi\nline"],
      ["1", "2", "3", "4"],
    ]);
  });
  it("detects comma, semicolon and tab delimiters", () => {
    expect(detectDelimiter(BANK_WINDHOEK)).toBe(",");
    expect(detectDelimiter(STANDARD_BANK)).toBe(";");
    expect(detectDelimiter(NEDBANK)).toBe("\t");
  });
});

describe("CSV statements", () => {
  it("reads a Bank Windhoek style export with preamble and debit/credit columns", () => {
    const r = parseCsvStatement(BANK_WINDHOEK);
    expect(r.headers).toEqual(["Date", "Description", "Reference", "Debit", "Credit", "Balance"]);
    expect(r.mapping).toMatchObject({ date: 0, description: 1, reference: 2, debit: 3, credit: 4, balance: 5, amount: null });
    expect(r.lines.map((l) => l.amountCents)).toEqual([390_000, 370_000, -561_240, -18_750]);
    expect(r.lines[0]).toMatchObject({ description: "EFT CREDIT", reference: "KWV001 LEVY" });
    expect(r.lines[1].reference).toBeNull();
    expect(r.closingBalanceCents).toBe(18_620_010);
    expect(iso(r.closingDate)).toBe("2026-11-30");
    expect(r.errors).toEqual([]);
  });
  it("reads an FNB Namibia style export (signed amount, yyyy/mm/dd)", () => {
    const r = parseCsvStatement(FNB_NAMIBIA);
    expect(r.lines).toHaveLength(3);
    expect(r.lines[0]).toMatchObject({ amountCents: 390_000, description: "MAGTAPE CREDIT KWV 009 LEVY NOV" });
    expect(r.lines[1].amountCents).toBe(-18_750);
    expect(iso(r.lines[2].date)).toBe("2026-11-30");
    expect(r.closingBalanceCents).toBe(1_631_250);
  });
  it("reads a Standard Bank style export (semicolons, comma decimals, month names)", () => {
    const r = parseCsvStatement(STANDARD_BANK);
    expect(r.lines.map((l) => [iso(l.date), l.amountCents, l.reference])).toEqual([
      ["2026-11-01", 920_000, "LDF002 RENT"],
      ["2026-11-02", -50_000, "NAMPOWER PREPAID"],
    ]);
  });
  it("reads a Nedbank style export (tabs, separate Dr/Cr column)", () => {
    const r = parseCsvStatement(NEDBANK);
    expect(r.mapping.date).toBe(0); // transaction date, not value date
    expect(r.mapping.drcr).toBe(4);
    expect(r.lines.map((l) => l.amountCents)).toEqual([390_000, -9_500]);
    expect(r.lines[0].description).toBe("INTERNET TRF FROM P IIPINGE");
  });
  it("guesses columns when there is no header row", () => {
    const r = parseCsvStatement("03/11/2026,PAYMENT KWV004 THANK YOU,3900.00,10000.00\n04/11/2026,BANK CHARGES,-12.00,9988.00\n");
    expect(r.headerRow).toBe(-1);
    expect(r.lines.map((l) => l.amountCents)).toEqual([390_000, -1_200]);
    expect(r.lines[0].description).toBe("PAYMENT KWV004 THANK YOU");
    expect(r.closingBalanceCents).toBe(998_800);
  });
  it("accepts a manual column mapping", () => {
    const text = "When,What,Money\n2026-11-03,Levy KWV002,100.00\n";
    expect(() => parseCsvStatement(text)).toThrow(BankImportError);
    const r = parseCsvStatement(text, { date: 0, description: 1, amount: 2 });
    expect(r.lines[0]).toMatchObject({ amountCents: 10_000, description: "Levy KWV002" });
  });
  it("skips opening/closing balance rows and reports unreadable rows", () => {
    const r = parseCsvStatement("Date,Description,Amount\n01/11/2026,Opening balance,0\n02/11/2026,Deposit,abc\n03/11/2026,Deposit KWV001,50\n31/11/2026,Bad date,5\n");
    expect(r.lines).toHaveLength(1);
    expect(r.errors.map((e) => e.message)).toEqual(["Unreadable amount", 'Unreadable date "31/11/2026"']);
  });
  it("handles descending exports when picking the closing balance", () => {
    const r = parseCsvStatement("Date,Description,Amount,Balance\n30/11/2026,Fee,-5.00,95.00\n01/11/2026,Deposit,100.00,100.00\n");
    expect(r.closingBalanceCents).toBe(9_500);
  });
  it("rejects an empty file", () => {
    expect(() => parseCsvStatement("\n\n")).toThrow(/empty/);
  });
});

describe("OFX", () => {
  it("parses SGML OFX with ledger balance and entities", () => {
    const r = parseOfx(OFX_SGML);
    expect(r.lines).toHaveLength(2);
    expect(r.lines[0]).toMatchObject({ amountCents: 390_000, description: "KWV003 Iipinge Levy Nov & arrears", bankId: "2026110301" });
    expect(iso(r.lines[0].date)).toBe("2026-11-03");
    expect(r.lines[1].amountCents).toBe(-18_750);
    expect(r.closingBalanceCents).toBe(18_620_010);
    expect(iso(r.closingDate)).toBe("2026-11-30");
  });
  it("parses XML OFX", () => {
    const r = parseOfx(OFX_XML);
    expect(r.lines[0]).toMatchObject({ amountCents: 150_000, reference: "ABC", bankId: "X1" });
    expect(r.closingBalanceCents).toBe(-2_500);
  });
  it("routes by file type", () => {
    expect(isOfx("statement.ofx", "")).toBe(true);
    expect(isOfx("x.csv", OFX_SGML)).toBe(true);
    expect(isOfx("x.csv", BANK_WINDHOEK)).toBe(false);
    expect(parseStatement("a.qfx", OFX_XML).format).toBe("OFX");
    expect(parseStatement("a.csv", FNB_NAMIBIA).format).toBe("CSV");
    expect(() => parseOfx("hello")).toThrow(BankImportError);
  });
});

describe("fingerprints", () => {
  it("are stable across re-imports and distinguish identical lines in one file", () => {
    const a = parseCsvStatement(FNB_NAMIBIA).lines;
    expect(fingerprintLines(a)).toEqual(fingerprintLines(parseCsvStatement(FNB_NAMIBIA).lines));
    const twice = [a[0], a[0]];
    const fp = fingerprintLines(twice);
    expect(fp[0]).not.toBe(fp[1]);
    expect(new Set(fingerprintLines(a)).size).toBe(3);
  });
  it("ignore case and spacing differences and use the OFX FITID", () => {
    const l = { date: new Date("2026-11-03T12:00:00Z"), amountCents: 100, description: "Kwv 001 levy", reference: null };
    expect(fingerprintLines([l])).toEqual(fingerprintLines([{ ...l, description: "KWV001 LEVY" }]));
    expect(fingerprintLines([{ ...l, amountCents: 101 }])).not.toEqual(fingerprintLines([l]));
    expect(fingerprintLines([{ ...l, bankId: "F1" }])).toEqual(["ofx:F1"]);
  });
});

const units: MatchUnit[] = [
  { id: "u1", label: "Unit 1", paymentReference: "KWV001", partyNames: ["Maria Shikongo"], openBalanceCents: 0, lastChargeCents: 390_000 },
  { id: "u7", label: "Unit 7", paymentReference: "KWV007", partyNames: ["Hendrik van Wyk"], openBalanceCents: 1_978_000, lastChargeCents: 410_000 },
  { id: "u9", label: "Unit 9", paymentReference: "KWV009", partyNames: ["Anna Botha"], openBalanceCents: 370_000, lastChargeCents: 370_000 },
  { id: "u10", label: "Unit 10", paymentReference: "KWV010", partyNames: ["Frans van der Merwe"], openBalanceCents: 370_000, lastChargeCents: 370_000 },
  { id: "u11", label: "Unit 11", paymentReference: "KWV011", partyNames: ["Saara Botha"], openBalanceCents: 465_000, lastChargeCents: 465_000 },
];

describe("reference matching", () => {
  it("splits payment references", () => {
    expect(splitReference("KWV009")).toEqual({ prefix: "KWV", number: 9 });
    expect(splitReference("kwv 12")).toEqual({ prefix: "KWV", number: 12 });
    expect(splitReference("123")).toBeNull();
  });
  it("finds references regardless of case, spacing, dashes and leading zeros", () => {
    for (const text of ["FNB CREDIT KWV009 LEVY", "kwv009", "Levy kwv 009", "KWV-9 nov", "K W V 0 0 9", "EFTKWV009", "ref:KWV009/levy"]) {
      expect(unitsByReference({ description: text, reference: null, amountCents: 1 }, units).map((u) => u.id), text).toEqual(["u9"]);
    }
  });
  it("does not confuse neighbouring numbers or other prefixes", () => {
    expect(unitsByReference({ description: "KWV0091", reference: null, amountCents: 1 }, units)).toEqual([]);
    expect(unitsByReference({ description: "EPE009", reference: null, amountCents: 1 }, units)).toEqual([]);
    expect(unitsByReference({ description: "KWV10", reference: null, amountCents: 1 }, units).map((u) => u.id)).toEqual(["u10"]);
    expect(referenceTokens("INV 2291")).toContainEqual({ prefix: "INV", number: 2291 });
  });
  it("looks at the reference field too", () => {
    expect(matchLine({ description: "EFT CREDIT", reference: "kwv001 levy", amountCents: 1 }, units)).toMatchObject({ status: "SUGGESTED", unitId: "u1", confidence: 0.99 });
  });
});

describe("matchLine", () => {
  it("gives high confidence to an exact reference whatever the amount", () => {
    const r = matchLine({ description: "FNB CREDIT KWV009 LEVY", reference: "KWV009", amountCents: 12_345 }, units);
    expect(r).toMatchObject({ status: "SUGGESTED", unitId: "u9" });
    expect(r.confidence).toBeGreaterThanOrEqual(0.95);
  });
  it("leaves lines with two different references unmatched", () => {
    expect(matchLine({ description: "KWV009 and KWV010", reference: null, amountCents: 740_000 }, units)).toMatchObject({ status: "UNMATCHED" });
  });
  it("suggests by unit label when the amount equals the balance owing or the last charge", () => {
    expect(matchLine({ description: "CASH DEPOSIT UNIT 7", reference: null, amountCents: 1_978_000 }, units)).toMatchObject({ status: "SUGGESTED", unitId: "u7", confidence: 0.8 });
    expect(matchLine({ description: "deposit unit7", reference: null, amountCents: 410_000 }, units)).toMatchObject({ status: "SUGGESTED", unitId: "u7" });
  });
  it("does not treat Unit 1 as Unit 10 or 11", () => {
    expect(labelMentioned("CASH UNIT 10", "Unit 1")).toBe(false);
    expect(labelMentioned("CASH UNIT 1 KWV", "Unit 1")).toBe(true);
    expect(labelMentioned("CASH UNIT 01", "Unit 1")).toBe(true);
    expect(labelMentioned("ERF 4401 LEVY", "Erf 4401")).toBe(true);
  });
  it("suggests by surname plus amount, but not when the surname is shared", () => {
    expect(matchLine({ description: "IB TRANSFER VAN WYK H", reference: null, amountCents: 410_000 }, units)).toMatchObject({ status: "SUGGESTED", unitId: "u7", confidence: 0.7 });
    // two Bothas, but only one is owed 465 000
    expect(matchLine({ description: "BOTHA", reference: null, amountCents: 465_000 }, units)).toMatchObject({ status: "SUGGESTED", unitId: "u11" });
    // two Bothas both fit 370 000? only Unit 9 does, Unit 11 owes 465 000
    expect(matchLine({ description: "BOTHA", reference: null, amountCents: 370_000 }, units)).toMatchObject({ unitId: "u9" });
  });
  it("is unmatched (with a hint) when the label is named but the amount differs", () => {
    const r = matchLine({ description: "CASH DEPOSIT UNIT 7 KWV", reference: "UNIT7", amountCents: 1_500_000 }, units);
    expect(r.status).toBe("UNMATCHED");
    expect(r.status === "UNMATCHED" && r.hintUnitId).toBe("u7");
  });
  it("is unmatched when nothing identifies the payer, and for money out", () => {
    expect(matchLine({ description: "DEPOSIT", reference: null, amountCents: 370_000 }, units)).toMatchObject({ status: "UNMATCHED", hintUnitId: null });
    expect(matchLine({ description: "KWV009", reference: null, amountCents: -100 }, units)).toMatchObject({ status: "UNMATCHED", reason: "Money out" });
  });
  it("ignores name particles when finding surnames", () => {
    expect(surnameOf("Frans van der Merwe")).toBe("MERWE");
    expect(surnameOf("Kalahari Auditors Inc.")).toBe("AUDITORS");
    expect(surnameOf("Li")).toBeNull();
  });
});

describe("expense suggestions and reconciliation", () => {
  const accounts = [
    { id: "a1", name: "Repairs and maintenance" },
    { id: "a2", name: "Bank charges" },
    { id: "a3", name: "Municipal rates and refuse" },
    { id: "a4", name: "Electricity and water" },
  ];
  it("suggests bank charges and municipal accounts from the description", () => {
    expect(suggestExpenseAccount("BANK CHARGES", accounts)?.id).toBe("a2");
    expect(suggestExpenseAccount("#MONTHLY ACCOUNT FEE", accounts)?.id).toBe("a2");
    expect(suggestExpenseAccount("DEBIT ORDER CITY OF WINDHOEK", accounts)?.id).toBe("a3");
    expect(suggestExpenseAccount("NAMPOWER PREPAID", accounts)?.id).toBe("a4");
    expect(suggestExpenseAccount("SOMETHING ELSE", accounts)).toBeNull();
  });
  it("reconciles the statement to the ledger after unposted lines", () => {
    expect(reconcile({ statementBalanceCents: 100_000, ledgerBalanceCents: 90_000, unpostedCents: 10_000 })).toEqual({ adjustedStatementCents: 90_000, differenceCents: 0, reconciled: true });
    expect(reconcile({ statementBalanceCents: 100_000, ledgerBalanceCents: 95_000, unpostedCents: 0 })?.differenceCents).toBe(5_000);
    expect(reconcile({ statementBalanceCents: null, ledgerBalanceCents: 1, unpostedCents: 0 })).toBeNull();
  });
});
