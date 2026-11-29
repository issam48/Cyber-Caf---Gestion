const { afterEach, test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { openDatabase } = require("../dist/main/electron/database.js");
const { BusinessService } = require("../dist/main/electron/service.js");
const { createWordDocument } = require("../dist/main/electron/word-export.js");
const { createAutomaticBackup, createBackupFolder, restoreDatabaseBackup, verifyBackup } = require("../dist/main/electron/backup.js");
const { unzipSync } = require("fflate");

const temporaryFolders = [];
const openContexts = [];
afterEach(() => {
  for (const context of openContexts.splice(0)) {
    if (context.db.open) context.db.close();
  }
  for (const folder of temporaryFolders.splice(0)) {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

function setup() {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "cafe-documents-"));
  temporaryFolders.push(folder);
  const context = openDatabase(folder);
  openContexts.push(context);
  const service = new BusinessService(context);
  service.saveBusinessSettings({
    name: "Café de test", address: "Alger", phone: "0550000000", email: "", website: "",
    rc: "", nif: "", nis: "", ai: "", bank_info: "", footer: "Merci",
    logo_path: "", signature_path: "",
  });
  return { context, service };
}

function draft(type, overrides = {}) {
  return {
    type, customer_id: null, related_document_id: null,
    customer: { name: "ليلى بن صالح", address: "الجزائر", phone: "0550", email: "", nif: "", notes: "" },
    issue_date: "2026-05-01", due_date: "", validity_days: null, payment_terms: "Espèces",
    notes: "", items: [{ description: "Service internet", quantity: 2, unit_price: 100, discount: 0, tax_rate: null }],
    issue_now: true, ...overrides,
  };
}

test("issues sequential unique invoice numbers and cancellation never reuses a number", () => {
  const { service, context } = setup();
  const first = service.saveDocument(draft("INVOICE"));
  const second = service.saveDocument(draft("INVOICE"));
  assert.equal(first.number, "FAC-2026-0001");
  assert.equal(second.number, "FAC-2026-0002");
  service.cancelDocument(first.id, "Erreur de saisie");
  const third = service.saveDocument(draft("INVOICE"));
  assert.equal(third.number, "FAC-2026-0003");
  assert.equal(context.db.prepare("SELECT COUNT(*) AS count FROM document_numbering_history").get().count, 3);
});

test("proforma conversion is one-time, keeps its original snapshot and copies line tax values", () => {
  const { service } = setup();
  service.saveTaxSettings({ enabled: true, default_rate: 9, price_mode: "HT" });
  const proforma = service.saveDocument(draft("PROFORMA", {
    items: [{ description: "Service", quantity: 3, unit_price: 125, discount: 4, tax_rate: 7 }],
  }));
  const oldSnapshot = proforma.business_snapshot;
  const oldItem = proforma.items[0];
  service.saveBusinessSettings({
    ...service.getBusinessSettings(), name: "Nom modifié",
  });
  const invoice = service.convertProforma(proforma.id);
  const updatedProforma = service.getDocument(proforma.id);
  assert.equal(invoice.number, "FAC-2026-0001");
  assert.equal(invoice.items[0].quantity, oldItem.quantity);
  assert.equal(invoice.items[0].unit_price, oldItem.unit_price);
  assert.equal(invoice.items[0].tax_rate, oldItem.tax_rate);
  assert.equal(invoice.items[0].line_ht, oldItem.line_ht);
  assert.equal(invoice.items[0].tax_amount, oldItem.tax_amount);
  assert.equal(invoice.business_snapshot, oldSnapshot);
  assert.equal(updatedProforma.business_snapshot, oldSnapshot);
  assert.equal(updatedProforma.status, "CONVERTED");
  assert.throws(() => service.convertProforma(proforma.id), /مسبقاً/);
});

test("TVA is optional and historical calculations remain unchanged after settings change", () => {
  const { service } = setup();
  const withoutTax = service.saveDocument(draft("INVOICE"));
  assert.equal(withoutTax.total_tax, 0);
  assert.equal(withoutTax.total_ttc, 200);
  service.saveTaxSettings({ enabled: true, default_rate: 10, price_mode: "HT" });
  const withTax = service.saveDocument(draft("INVOICE"));
  assert.equal(withTax.subtotal_ht, 200);
  assert.equal(withTax.total_tax, 20);
  assert.equal(withTax.total_ttc, 220);
  service.saveTaxSettings({ enabled: false, default_rate: null, price_mode: "TTC" });
  assert.equal(service.getDocument(withTax.id).total_tax, 20);
  assert.equal(service.saveDocument(draft("INVOICE")).total_tax, 0);
});

test("drafts do not consume numbers; official issuance validates shop settings", () => {
  const { service } = setup();
  const saved = service.saveDocument(draft("INVOICE", { issue_now: false }));
  assert.equal(saved.number, null);
  const issued = service.issueDocument(saved.id);
  assert.equal(issued.number, "FAC-2026-0001");
});

test("documents can be edited while issued numbers remain unchanged, then hidden from the archive", () => {
  const { service } = setup();
  const draftDocument = service.saveDocument(draft("QUOTE", { issue_now: false }));
  const editedDraft = service.updateDocument(draftDocument.id, draft("QUOTE", {
    issue_now: false,
    notes: "نسخة معدلة",
    items: [{ description: "خدمة إضافية", quantity: 3, unit_price: 150, discount: 0, tax_rate: null }],
  }));
  assert.equal(editedDraft.status, "DRAFT");
  assert.equal(editedDraft.number, null);
  assert.equal(editedDraft.notes, "نسخة معدلة");
  assert.equal(editedDraft.total_ttc, 450);

  const invoice = service.saveDocument(draft("INVOICE"));
  const editedInvoice = service.updateDocument(invoice.id, draft("INVOICE", {
    issue_date: "2026-06-01",
    items: [{ description: "خدمة معدلة", quantity: 1, unit_price: 300, discount: 0, tax_rate: null }],
  }));
  assert.equal(editedInvoice.number, invoice.number);
  assert.equal(editedInvoice.status, "ISSUED");
  assert.equal(editedInvoice.total_ttc, 300);
  assert.ok(service.getHistory(invoice.id).some((entry) => /تعديل/.test(entry.reason)));

  service.deleteDocument(invoice.id);
  assert.equal(service.getDocument(invoice.id), null);
  assert.equal(service.listDocuments({ search: "", type: "", status: "", from: "", to: "" })
    .some((document) => document.id === invoice.id), false);
  assert.equal(service.saveDocument(draft("INVOICE")).number, "FAC-2026-0002");
});

test("documents linked to payments cannot be edited", () => {
  const { service } = setup();
  const invoice = service.saveDocument(draft("INVOICE"));
  service.addPayment({ invoice_id: invoice.id, amount: 25, method: "Espèces", date: "2026-05-02" });
  assert.throws(() => service.updateDocument(invoice.id, draft("INVOICE")), /مرتبط بدفعة/);
});

test("payment creates a receipt and updates invoice balance transactionally", () => {
  const { service } = setup();
  const invoice = service.saveDocument(draft("INVOICE"));
  const updated = service.addPayment({ invoice_id: invoice.id, amount: 75, method: "Espèces", date: "2026-05-02" });
  assert.equal(updated.paid_amount, 75);
  assert.equal(updated.balance, 125);
  const receipts = service.listDocuments({ search: "", type: "RECEIPT", status: "", from: "", to: "" });
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].number, "REC-2026-0001");
  assert.throws(() => service.addPayment({ invoice_id: invoice.id, amount: 126, method: "Espèces", date: "2026-05-02" }), /يتجاوز/);
  assert.throws(() => service.duplicateDocument(receipts[0].id), /لا يمكن نسخ إيصال/);
  service.cancelDocument(updated.id, "Erreur de facturation");
  assert.equal(service.getDocument(updated.id).status, "CANCELLED");
});

test("credit notes require an issued invoice and remain navigable as related records", () => {
  const { service } = setup();
  const invoice = service.saveDocument(draft("INVOICE"));
  const creditNote = service.saveDocument(draft("CREDIT_NOTE", {
    related_document_id: invoice.id,
    notes: "Correction d'un article",
    items: [{ description: "Correction", quantity: 1, unit_price: 25, discount: 0, tax_rate: null }],
  }));
  assert.equal(creditNote.number, "AV-2026-0001");
  assert.equal(service.getRelatedDocuments(invoice.id)[0].id, creditNote.id);
  assert.equal(service.getRelatedDocuments(creditNote.id)[0].id, invoice.id);
  assert.throws(() => service.saveDocument(draft("CREDIT_NOTE")), /فاتورة مرتبطة/);
});

test("document archive supports amount range filters", () => {
  const { service } = setup();
  service.saveDocument(draft("INVOICE"));
  service.saveDocument(draft("INVOICE", {
    items: [{ description: "Forfait", quantity: 1, unit_price: 500, discount: 0, tax_rate: null }],
  }));
  const result = service.listDocuments({
    search: "", type: "", status: "", from: "", to: "", min_amount: "300", max_amount: "600",
  });
  assert.equal(result.length, 1);
  assert.equal(result[0].total_ttc, 500);
});

test("service suggestions are saved with prices and update an existing suggestion", () => {
  const { service, context } = setup();
  const first = service.saveServiceSuggestion({
    description: "Installation d’une caméra de vidéosurveillance",
    unit_price: 4500,
  });
  assert.equal(first.unit_price, 4500);
  const updated = service.saveServiceSuggestion({
    description: "Installation d’une caméra de vidéosurveillance",
    unit_price: 5000,
  });
  assert.equal(updated.id, first.id);
  assert.equal(service.listServiceSuggestions().length, 1);
  assert.equal(service.listServiceSuggestions()[0].unit_price, 5000);
  assert.throws(() => service.saveServiceSuggestion({ description: "Service invalide", unit_price: -1 }), /سعراً/);
  assert.equal(context.db.pragma("user_version", { simple: true }), 10);
});

test("frequent note suggestions are saved, listed and deleted", () => {
  const { service } = setup();
  const saved = service.saveNoteSuggestion("Merci pour votre confiance.");
  assert.equal(saved.text, "Merci pour votre confiance.");
  assert.deepEqual(service.listNoteSuggestions().map((item) => item.text), ["Merci pour votre confiance."]);
  assert.throws(() => service.saveNoteSuggestion("   "), /نص الملاحظة مطلوب/);
  service.deleteNoteSuggestion(saved.id);
  assert.deepEqual(service.listNoteSuggestions(), []);
});

test("daily income is calculated from opening and closing values and updates one record per date", () => {
  const { service, context } = setup();
  const first = service.saveDailyIncome({
    business_date: "2026-11-25", opening_amount: 1250, closing_amount: 1875.5,
    revenue_amount: 1000, expenses_amount: 250, shop_expenses_amount: 124.5,
  });
  assert.equal(first.daily_income, 625.5);
  assert.equal(first.revenue_amount, 1000);
  assert.equal(first.expenses_amount, 250);
  assert.equal(first.shop_expenses_amount, 124.5);
  const updated = service.saveDailyIncome({
    business_date: "2026-11-25", opening_amount: 1300, closing_amount: 1900,
    revenue_amount: 1200, expenses_amount: 300, shop_expenses_amount: 300,
  });
  assert.equal(updated.id, first.id);
  assert.equal(updated.daily_income, 600);
  assert.equal(service.listDailyIncome().length, 1);
  assert.equal(context.db.pragma("user_version", { simple: true }), 10);
  assert.throws(() => service.saveDailyIncome({
    business_date: "2026-02-30", opening_amount: 10, closing_amount: 20, revenue_amount: 10, expenses_amount: 0, shop_expenses_amount: 0,
  }), /تاريخاً صحيحاً/);
  assert.throws(() => service.saveDailyIncome({
    business_date: "2026-11-26", opening_amount: -1, closing_amount: 20, revenue_amount: 10, expenses_amount: 0, shop_expenses_amount: 0,
  }), /مبلغاً صحيحاً/);
});

test("daily expenses are named, listed, totaled and deleted", () => {
  const { service } = setup();
  const shopCategory = service.listExpenseCategories().find((category) => category.name === "مصروفات المحل");
  service.saveDailyIncome({
    business_date: "2026-11-29", opening_amount: 1000, closing_amount: 1300,
    revenue_amount: 500, expenses_amount: 0, shop_expenses_amount: 0,
  });
  const electricity = service.addDailyExpense({
    business_date: "2026-11-29", name: "Facture d’électricité", amount: 120, expense_type: "SHOP", category_id: shopCategory.id,
  });
  const supplies = service.addDailyExpense({
    business_date: "2026-11-29", name: "Cartouches", amount: 80, expense_type: "GENERAL", category_id: shopCategory.id,
  });
  assert.equal(service.listDailyExpenses("2026-11-29").length, 2);
  const record = service.listDailyIncome().find((item) => item.business_date === "2026-11-29");
  assert.equal(record.expenses_amount, 80);
  assert.equal(record.shop_expenses_amount, 120);
  assert.equal(record.daily_income, 300);
  service.deleteDailyExpense(electricity.id);
  assert.equal(service.listDailyExpenses("2026-11-29").length, 1);
  assert.equal(service.listDailyExpenses("2026-11-29")[0].id, supplies.id);
});

test("opening is saved once and closing calculates revenue", () => {
  const { service } = setup();
  service.saveDailyOpening("2026-11-29", 1000);
  const category = service.listExpenseCategories()[0];
  service.addDailyExpense({
    business_date: "2026-11-29", name: "Électricité", amount: 200,
    expense_type: "SHOP", category_id: category.id,
  });
  const finalized = service.finalizeDailyIncome("2026-11-29", 1500);
  assert.equal(finalized.daily_income, 500);
  assert.equal(finalized.revenue_amount, 700);
  assert.equal(finalized.shop_expenses_amount, 200);
});

test("issued documents export as a valid DOCX archive", async () => {
  const { service } = setup();
  const invoice = service.saveDocument(draft("INVOICE", { notes: "Texte de note en couleur normale." }));
  const output = await createWordDocument(invoice);
  assert.equal(output.subarray(0, 2).toString("ascii"), "PK");
  const contents = unzipSync(output);
  assert.ok(contents["[Content_Types].xml"]);
  const documentXml = Buffer.from(contents["word/document.xml"]).toString("utf8");
  assert.match(documentXml, /FACTURE/);
  assert.match(documentXml, /Notes/);
  assert.match(documentXml, /Texte de note en couleur normale\./);
  assert.match(documentXml, /ليلى بن صالح/);
  assert.match(documentXml, /w:bidi/);
});

test("Word files are stored locally, renamed and copied back with their original content", () => {
  const { service, context } = setup();
  const source = path.join(context.userDataPath, "original.docx");
  fs.writeFileSync(source, "word document bytes");
  const uploaded = service.addManagedFile(source, "نموذج تسجيل", 1);
  assert.equal(uploaded.display_name, "نموذج تسجيل");
  assert.equal(uploaded.extension, ".docx");
  assert.equal(fs.readFileSync(service.getManagedFilePath(uploaded.id), "utf8"), "word document bytes");
  assert.throws(() => service.getManagedFilePath(9999), /الملف غير موجود/);
  assert.equal(service.listFiles("تسجيل", null).length, 1);
  const renamed = service.renameManagedFile(uploaded.id, "استمارة العميل");
  assert.equal(renamed.display_name, "استمارة العميل");
  const download = path.join(context.userDataPath, "downloaded.docx");
  service.copyManagedFile(uploaded.id, download);
  assert.equal(fs.readFileSync(download, "utf8"), "word document bytes");
  const unsupported = path.join(context.userDataPath, "unsupported.txt");
  fs.writeFileSync(unsupported, "not a supported document");
  const category = service.addFileCategory("جداول Excel");
  const spreadsheet = path.join(context.userDataPath, "table.xlsx");
  fs.writeFileSync(spreadsheet, "excel bytes");
  const excelFile = service.addManagedFile(spreadsheet, "جدول الخدمات", category.id);
  assert.equal(excelFile.extension, ".xlsx");
  assert.equal(service.listFiles("", category.id)[0].id, excelFile.id);
  const storedExcelPath = service.getManagedFilePath(excelFile.id);
  service.deleteManagedFile(excelFile.id);
  assert.equal(service.listFiles("", category.id).length, 0);
  assert.equal(fs.existsSync(storedExcelPath), false);
  assert.throws(() => service.getManagedFilePath(excelFile.id), /الملف غير موجود/);
  service.reorderFileCategories([category.id, 1]);
  assert.equal(service.listFileCategories()[0].id, category.id);
  assert.throws(() => service.addManagedFile(unsupported, "غير مدعوم", 1), /Word وPDF وExcel/);
  const pdfPath = path.join(context.userDataPath, "guide.pdf");
  fs.writeFileSync(pdfPath, "pdf bytes");
  assert.equal(service.addManagedFile(pdfPath, "دليل PDF", 1).extension, ".pdf");
});

test("backup contains persistent SQLite data and passes integrity verification", () => {
  const { service, context } = setup();
  service.saveDocument(draft("INVOICE"));
  fs.writeFileSync(path.join(context.attachmentsPath, "logo.png"), Buffer.from("local attachment"));
  const wordSource = path.join(context.userDataPath, "backup.docx");
  fs.writeFileSync(wordSource, "backup word content");
  service.addManagedFile(wordSource, "ملف محفوظ", 1);
  const target = path.join(context.userDataPath, "backup-test");
  createBackupFolder(context, target);
  verifyBackup(target);
  const backupDb = require("better-sqlite3");
  const restored = new backupDb(path.join(target, "business.sqlite"), { readonly: true });
  assert.equal(restored.prepare("SELECT COUNT(*) AS count FROM documents").get().count, 1);
  assert.equal(restored.pragma("integrity_check", { simple: true }), "ok");
  restored.close();
  assert.equal(fs.readFileSync(path.join(target, "attachments", "logo.png"), "utf8"), "local attachment");
  assert.equal(createAutomaticBackup(context), path.join(context.userDataPath, "automatic-backups", `backup-${new Date().toISOString().slice(0, 10)}`));
  assert.equal(createAutomaticBackup(context), null);
  service.saveDocument(draft("INVOICE"));
  fs.writeFileSync(path.join(context.attachmentsPath, "logo.png"), "newer attachment");
  const restoredContext = restoreDatabaseBackup(context, target);
  openContexts.push(restoredContext);
  const restoredService = new BusinessService(restoredContext);
  assert.equal(restoredService.listDocuments({ search: "", type: "", status: "", from: "", to: "" }).length, 1);
  assert.equal(fs.readFileSync(path.join(restoredContext.attachmentsPath, "logo.png"), "utf8"), "local attachment");
  const restoredWordFile = restoredService.listFiles("ملف محفوظ", null)[0];
  const restoredWordPath = path.join(restoredContext.userDataPath, "restored.docx");
  restoredService.copyManagedFile(restoredWordFile.id, restoredWordPath);
  assert.equal(fs.readFileSync(restoredWordPath, "utf8"), "backup word content");
});

test("database migration keeps existing Word files in the default category", () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "cafe-legacy-files-"));
  temporaryFolders.push(folder);
  fs.mkdirSync(path.join(folder, "attachments", "word_documents"), { recursive: true });
  const legacyDocumentPath = path.join(folder, "attachments", "word_documents", "saved.docx");
  fs.writeFileSync(legacyDocumentPath, "legacy word data");
  const legacyDatabase = new (require("better-sqlite3"))(path.join(folder, "business.sqlite"));
  legacyDatabase.exec(`
    CREATE TABLE documents (
      id INTEGER PRIMARY KEY, number TEXT UNIQUE, type TEXT NOT NULL, status TEXT NOT NULL,
      customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
      customer_snapshot TEXT NOT NULL, business_snapshot TEXT NOT NULL, tax_snapshot TEXT NOT NULL,
      subtotal_ht REAL NOT NULL DEFAULT 0, total_tax REAL NOT NULL DEFAULT 0, total_ttc REAL NOT NULL DEFAULT 0,
      paid_amount REAL NOT NULL DEFAULT 0, balance REAL NOT NULL DEFAULT 0,
      issue_date TEXT NOT NULL, due_date TEXT NOT NULL DEFAULT '', validity_days INTEGER,
      payment_terms TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '',
      cancel_reason TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE word_documents (
      id INTEGER PRIMARY KEY, display_name TEXT NOT NULL, original_name TEXT NOT NULL,
      stored_name TEXT NOT NULL UNIQUE, extension TEXT NOT NULL, size_bytes INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );
    INSERT INTO word_documents VALUES (9, 'قديم', 'saved.docx', 'saved.docx', '.docx', 16, '2026-01-01T00:00:00.000Z');
    PRAGMA user_version = 2;
  `);
  legacyDatabase.close();
  const context = openDatabase(folder);
  openContexts.push(context);
  assert.ok(context.db.pragma("table_info(documents)").some((column) => column.name === "deleted_at"));
  assert.equal(context.db.pragma("user_version", { simple: true }), 10);
  const service = new BusinessService(context);
  const migrated = service.listFiles("", null);
  assert.equal(migrated.length, 1);
  assert.equal(migrated[0].display_name, "قديم");
  assert.equal(migrated[0].category_name, "غير مصنف");
  const copy = path.join(folder, "migrated.docx");
  service.copyManagedFile(migrated[0].id, copy);
  assert.equal(fs.readFileSync(copy, "utf8"), "legacy word data");
});
