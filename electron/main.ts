import { app, BrowserWindow, dialog, ipcMain, nativeImage, shell } from "electron";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { openDatabase, type DatabaseContext } from "./database";
import { createAutomaticBackup, createBackupFolder, restoreDatabaseBackup } from "./backup";
import { BusinessService } from "./service";
import { createWordDocument, type WordDocumentImage } from "./word-export";
import ExcelJS from "exceljs";
import { Document, Packer, Paragraph, Table, TableCell, TableRow, TextRun, WidthType } from "docx";
import type { BusinessSettings, DocumentRecord } from "../shared/types";

let context: DatabaseContext;
let service: BusinessService;
let mainWindow: BrowserWindow | null = null;
const now = () => new Date().toISOString();

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1050,
    minHeight: 700,
    backgroundColor: "#f5f7fb",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  if (!app.isPackaged) {
    void mainWindow.loadURL("http://127.0.0.1:5173");
  } else {
    void mainWindow.loadFile(path.join(__dirname, "..", "..", "renderer", "index.html"));
  }
  mainWindow.on("closed", () => { mainWindow = null; });
}

function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]!);
}

function imageData(filePath: string): string {
  try {
    const extension = path.extname(filePath).toLowerCase();
    const mime = extension === ".png" ? "image/png" : extension === ".webp" ? "image/webp" : "image/jpeg";
    return `data:${mime};base64,${fs.readFileSync(filePath).toString("base64")}`;
  } catch {
    return "";
  }
}

function renderDocument(document: DocumentRecord): string {
  const business = JSON.parse(document.business_snapshot) as BusinessSettings;
  const customer = JSON.parse(document.customer_snapshot) as { name?: string; address?: string; phone?: string; email?: string; nif?: string };
  const tax = JSON.parse(document.tax_snapshot) as { enabled: boolean };
  const title: Record<string, string> = {
    INVOICE: "FACTURE", PROFORMA: "FACTURE PROFORMA", QUOTE: "DEVIS",
    PURCHASE_ORDER: "BON DE COMMANDE", RECEIPT: "REÇU DE PAIEMENT", CREDIT_NOTE: "AVOIR",
  };
  const rows = (document.items ?? []).map((item) =>
    `<tr><td>${escapeHtml(item.description)}</td><td>${escapeHtml(item.quantity)}</td>` +
    `<td>${moneyFormat(item.unit_price)} DZD</td><td>${escapeHtml(item.discount)}%</td>` +
    `<td>${moneyFormat(item.line_ht)} DZD</td>${tax.enabled ? `<td>${item.tax_rate ?? "—"}%<br>${moneyFormat(item.tax_amount)} DZD</td>` : ""}` +
    `<td>${moneyFormat(item.line_ttc)} DZD</td></tr>`).join("");
  const logo = business.logo_path ? `<img class="logo" src="${imageData(business.logo_path)}">` : "";
  const signature = business.signature_path ? `<img class="signature" src="${imageData(business.signature_path)}">` : "";
  return `<!doctype html><html lang="fr"><head><meta charset="utf-8"><style>
    @page{size:A4;margin:16mm}*{box-sizing:border-box}body{font-family:Arial,"Noto Naskh Arabic",sans-serif;color:#1b2737;font-size:12px}
    .head{display:flex;justify-content:space-between;border-bottom:3px solid #166f68;padding-bottom:16px}
    .brand{display:flex;gap:14px;align-items:center}.logo{max-width:100px;max-height:72px;object-fit:contain}
    h1{font-size:27px;color:#166f68;margin:18px 0 4px}.muted{color:#64748b;line-height:1.6}
    .number{font-size:16px;font-weight:bold}.row{display:flex;justify-content:space-between;gap:30px;margin:22px 0}
    .box{width:50%;background:#f4f7f8;padding:12px;border-radius:6px;line-height:1.8}
    table{width:100%;border-collapse:collapse;margin:18px 0}th{background:#166f68;color:#fff;text-align:start}
    th,td{border:1px solid #dce4e8;padding:8px;vertical-align:top}td:nth-child(n+2){text-align:end}
    .summary{width:45%;margin-inline-start:auto}.summary td{border:0;border-bottom:1px solid #e6eaed}
    .total{font-weight:bold;font-size:15px;color:#166f68}.foot{border-top:1px solid #ccd5dc;margin-top:40px;padding-top:12px;display:flex;justify-content:space-between}
    .notes{margin-top:22px}.notes h2{margin:0 0 7px;color:#166f68;font-size:15px}.notes p{margin:0;color:#1b2737;line-height:1.6;white-space:pre-wrap}
    .signature{max-width:120px;max-height:75px;object-fit:contain}.arabic{direction:auto;unicode-bidi:plaintext}
    </style></head><body>
    <header class="head"><div class="brand">${logo}<div><strong>${escapeHtml(business.name)}</strong><div class="muted">${escapeHtml(business.address)}<br>${escapeHtml(business.phone)} ${escapeHtml(business.email)}</div></div></div>
    <div class="muted">RC: ${escapeHtml(business.rc)} · NIF: ${escapeHtml(business.nif)}<br>NIS: ${escapeHtml(business.nis)} · AI: ${escapeHtml(business.ai)}</div></header>
    <h1>${title[document.type] ?? "DOCUMENT"}</h1><div class="number">${escapeHtml(document.number ?? "BROUILLON")}</div>
    <div class="row"><section class="box"><strong>Client</strong><br><span class="arabic">${escapeHtml(customer.name)}</span><br>
    <span class="arabic">${escapeHtml(customer.address)}</span><br>${escapeHtml(customer.phone)}<br>${escapeHtml(customer.email)}<br>NIF: ${escapeHtml(customer.nif)}</section>
    <section class="box"><strong>Date:</strong> ${formatDate(document.issue_date)}<br>
    ${document.due_date ? `<strong>Échéance:</strong> ${formatDate(document.due_date)}<br>` : ""}
    ${document.validity_days ? `<strong>Validité:</strong> ${document.validity_days} jours<br>` : ""}
    <strong>Conditions de paiement:</strong> ${escapeHtml(document.payment_terms)}</section></div>
    <table><thead><tr><th>Désignation</th><th>Qté</th><th>Prix unitaire</th><th>Remise</th><th>HT</th>${tax.enabled ? "<th>TVA</th>" : ""}<th>TTC</th></tr></thead><tbody>${rows}</tbody></table>
    <table class="summary"><tbody><tr><td>Total HT</td><td>${moneyFormat(document.subtotal_ht)} DZD</td></tr>
    ${tax.enabled ? `<tr><td>TVA</td><td>${moneyFormat(document.total_tax)} DZD</td></tr>` : ""}
    <tr class="total"><td>Total ${tax.enabled ? "TTC" : ""}</td><td>${moneyFormat(document.total_ttc)} DZD</td></tr>
    ${document.type === "INVOICE" ? `<tr><td>Payé</td><td>${moneyFormat(document.paid_amount)} DZD</td></tr><tr><td>Reste à payer</td><td>${moneyFormat(document.balance)} DZD</td></tr>` : ""}</tbody></table>
    ${document.notes ? `<section class="notes"><h2>Notes</h2><p>${escapeHtml(document.notes)}</p></section>` : ""}
    <footer class="foot"><div>${escapeHtml(business.footer)}<br>${escapeHtml(business.bank_info)}</div><div>Signature et cachet<br>${signature}</div></footer>
    </body></html>`;
}

function moneyFormat(value: number): string {
  return new Intl.NumberFormat("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value);
}

function formatDate(value: string): string {
  if (!value) return "";
  const date = new Date(`${value.slice(0, 10)}T00:00:00`);
  return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat("fr-FR").format(date);
}

async function printDocument(id: number, exportPdf: boolean): Promise<string | null> {
  const document = service.getDocument(id);
  if (!document) throw new Error("Document introuvable.");
  const printDirectory = fs.mkdtempSync(path.join(app.getPath("temp"), "cyber-cafe-print-"));
  const htmlPath = path.join(printDirectory, "document.html");
  let printWindow: BrowserWindow | null = null;
  try {
    fs.writeFileSync(htmlPath, renderDocument(document), "utf8");
    const documentWindow = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
    printWindow = documentWindow;
    await documentWindow.loadFile(htmlPath);
    if (exportPdf) {
      const { canceled, filePath } = await dialog.showSaveDialog(mainWindow!, {
        title: "Exporter le document en PDF",
        defaultPath: `${document.number ?? "document"}.pdf`,
        filters: [{ name: "PDF", extensions: ["pdf"] }],
      });
      if (canceled || !filePath) return null;
      const pdf = await documentWindow.webContents.printToPDF({ pageSize: "A4", printBackground: true });
      fs.writeFileSync(filePath, pdf);
      return filePath;
    }
    return await new Promise<string | null>((resolve, reject) => {
      documentWindow.webContents.print({ printBackground: true }, (success, failureReason) => {
        if (success) resolve("printed");
        else reject(new Error(failureReason || "تعذرت طباعة المستند."));
      });
    });
  } finally {
    if (printWindow && !printWindow.isDestroyed()) printWindow.close();
    fs.rmSync(printDirectory, { recursive: true, force: true });
  }
}

function wordImage(filePath: string): WordDocumentImage | undefined {
  if (!filePath) return undefined;
  const image = nativeImage.createFromPath(filePath);
  if (image.isEmpty()) throw new Error(`تعذر قراءة صورة المستند: ${filePath}`);
  const dimensions = image.getSize();
  const scale = Math.min(1, 100 / dimensions.width, 60 / dimensions.height);
  return {
    data: image.toPNG(),
    width: Math.max(1, Math.round(dimensions.width * scale)),
    height: Math.max(1, Math.round(dimensions.height * scale)),
  };
}

async function openDocumentWord(id: number): Promise<void> {
  const document = service.getDocument(id);
  if (!document) throw new Error("Document introuvable.");
  const business = JSON.parse(document.business_snapshot) as BusinessSettings;
  const buffer = await createWordDocument(document, {
    logo: wordImage(business.logo_path),
    signature: wordImage(business.signature_path),
  });
  const wordDirectory = path.join(app.getPath("temp"), "cyber-cafe-word");
  fs.mkdirSync(wordDirectory, { recursive: true });
  const safeNumber = (document.number ?? `document-${id}`).replace(/[<>:"/\\|?*]/g, "_");
  const wordPath = path.join(wordDirectory, `${safeNumber}-${randomUUID()}.docx`);
  fs.writeFileSync(wordPath, buffer);
  const error = await shell.openPath(wordPath);
  if (error) throw new Error(`تعذر فتح المستند في تطبيق Word الافتراضي: ${error}`);
}

function registerHandlers(): void {
  ipcMain.handle("business:get", () => service.getBusinessSettings());
  ipcMain.handle("business:save", (_event, value: BusinessSettings) => service.saveBusinessSettings(value));
  ipcMain.handle("tax:get", () => service.getTaxSettings());
  ipcMain.handle("tax:save", (_event, value) => service.saveTaxSettings(value));
  ipcMain.handle("sequences:get", () => service.getSequences());
  ipcMain.handle("sequences:save", (_event, values) => service.saveSequences(values));
  ipcMain.handle("service-suggestions:list", () => service.listServiceSuggestions());
  ipcMain.handle("service-suggestions:save", (_event, value) => service.saveServiceSuggestion(value));
  ipcMain.handle("note-suggestions:list", () => service.listNoteSuggestions());
  ipcMain.handle("note-suggestions:save", (_event, text) => service.saveNoteSuggestion(text));
  ipcMain.handle("note-suggestions:delete", (_event, id) => service.deleteNoteSuggestion(id));
  ipcMain.handle("image:choose", async () => {
    const result = await dialog.showOpenDialog(mainWindow!, {
      properties: ["openFile"], filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "webp"] }],
    });
    return result.canceled ? null : service.saveImage(result.filePaths[0]);
  });
  ipcMain.handle("customers:list", (_event, search: string) => service.listCustomers(search));
  ipcMain.handle("customers:save", (_event, value) => service.saveCustomer(value));
  ipcMain.handle("customers:summary", (_event, id: number) => service.customerSummary(id));
  ipcMain.handle("documents:list", (_event, filters) => service.listDocuments(filters));
  ipcMain.handle("documents:get", (_event, id: number) => service.getDocument(id));
  ipcMain.handle("documents:related", (_event, id: number) => service.getRelatedDocuments(id));
  ipcMain.handle("documents:save", (_event, value) => service.saveDocument(value));
  ipcMain.handle("documents:update", (_event, id: number, value) => service.updateDocument(id, value));
  ipcMain.handle("documents:delete", (_event, id: number) => service.deleteDocument(id));
  ipcMain.handle("documents:issue", (_event, id: number) => service.issueDocument(id));
  ipcMain.handle("documents:convert", (_event, id: number) => service.convertProforma(id));
  ipcMain.handle("documents:cancel", (_event, id: number, reason: string) => service.cancelDocument(id, reason));
  ipcMain.handle("documents:duplicate", (_event, id: number) => service.duplicateDocument(id));
  ipcMain.handle("documents:quote-status", (_event, id: number, status) => service.setQuoteStatus(id, status));
  ipcMain.handle("payments:add", (_event, value) => service.addPayment(value));
  ipcMain.handle("documents:history", (_event, id: number) => service.getHistory(id));
  ipcMain.handle("documents:print", (_event, id: number, exportPdf: boolean) => printDocument(id, exportPdf));
  ipcMain.handle("documents:open-word", (_event, id: number) => openDocumentWord(id));
  ipcMain.handle("data:open-folder", () => shell.openPath(context.userDataPath));
  ipcMain.handle("backup:create", async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow!, {
      title: "اختر مكان حفظ النسخة الاحتياطية", properties: ["openDirectory", "createDirectory"],
    });
    if (canceled || !filePaths[0]) return null;
    const target = path.join(filePaths[0], `cyber-cafe-backup-${new Date().toISOString().replace(/[:.]/g, "-")}`);
    return createBackupFolder(context, target);
  });
  ipcMain.handle("backup:restore", async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow!, {
      title: "اختر مجلد النسخة الاحتياطية", properties: ["openDirectory"],
    });
    if (canceled || !filePaths[0]) return;
    const backupPath = filePaths[0];
    try {
      context = restoreDatabaseBackup(context, backupPath);
      service = new BusinessService(context);
      mainWindow?.reload();
    } catch (error) {
      if (!context.db.open) context = openDatabase(context.userDataPath);
      service = new BusinessService(context);
      throw error;
    }
  });
  ipcMain.handle("files:list", (_event, search: string, categoryId: number | null) => service.listFiles(search, categoryId));
  ipcMain.handle("files:categories", () => service.listFileCategories());
  ipcMain.handle("files:add-category", (_event, name: string) => service.addFileCategory(name));
  ipcMain.handle("files:reorder-categories", (_event, ids: number[]) => service.reorderFileCategories(ids));
  ipcMain.handle("files:upload", async (_event, displayName: string, categoryId: number) => {
    const result = await dialog.showOpenDialog(mainWindow!, {
      title: "اختر ملفاً",
      properties: ["openFile"],
      filters: [{ name: "مستندات Word وPDF وExcel", extensions: ["doc", "docx", "pdf", "xls", "xlsx"] }],
    });
    if (result.canceled || !result.filePaths[0]) return null;
    return service.addManagedFile(result.filePaths[0], displayName, categoryId);
  });
  ipcMain.handle("files:rename", (_event, id: number, displayName: string) =>
    service.renameManagedFile(id, displayName));
  ipcMain.handle("files:delete", (_event, id: number) => service.deleteManagedFile(id));
  ipcMain.handle("files:set-category", (_event, id: number, categoryId: number) =>
    service.setManagedFileCategory(id, categoryId));
  ipcMain.handle("files:download", async (_event, id: number) => {
    const file = service.getManagedFile(id);
    if (!file) throw new Error("الملف غير موجود.");
    const safeName = file.display_name.replace(/[<>:"\\|?*]/g, "_").replace(/\//g, "_").replace(/[. ]+$/g, "").trim() || "word-document";
    const result = await dialog.showSaveDialog(mainWindow!, {
      title: "حفظ نسخة من الملف",
      defaultPath: `${safeName}${file.extension}`,
      filters: [{ name: "الملف الأصلي", extensions: [file.extension.slice(1)] }],
    });
    if (result.canceled || !result.filePath) return null;
    return service.copyManagedFile(id, result.filePath);
  });
  ipcMain.handle("files:open", async (_event, id: number) => {
    const file = service.getManagedFile(id);
    if (!file) throw new Error("الملف غير موجود.");
    const filePath = service.getManagedFilePath(id);
    if (file.extension === ".pdf") {
      await shell.openExternal(pathToFileURL(filePath).href);
      return;
    }
    const error = await shell.openPath(filePath);
    if (error) throw new Error(`تعذر فتح الملف في التطبيق الافتراضي: ${error}`);
  });
  ipcMain.handle("income:list", () => service.listDailyIncome());
  ipcMain.handle("income:save", (_event, value) => service.saveDailyIncome(value));
  ipcMain.handle("income-expenses:list", (_event, date: string) => service.listDailyExpenses(date));
  ipcMain.handle("income-expenses:add", (_event, value) => service.addDailyExpense(value));
  ipcMain.handle("income-expenses:delete", (_event, id: number) => service.deleteDailyExpense(id));
  ipcMain.handle("income:opening-save", (_event, date: string, amount: number) => service.saveDailyOpening(date, amount));
  ipcMain.handle("income:closing-save", (_event, date: string, amount: number) => service.finalizeDailyIncome(date, amount));
  ipcMain.handle("expense-categories:list", () => service.listExpenseCategories());
  ipcMain.handle("expense-categories:add", (_event, name: string) => service.addExpenseCategory(name));
  ipcMain.handle("income:export", async (_event, from: string, to: string, format: "xlsx" | "docx") => {
    const rows = service.getIncomeReport(from, to);
    const expenses = service.getExpenseReport(from, to);
    const reportFolder = path.join(context.attachmentsPath, "income_reports");
    fs.mkdirSync(reportFolder, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const filePath = path.join(reportFolder, `rapport-revenus-${from}-${to}-${stamp}.${format}`);
    const totals = rows.reduce((sum, row) => ({
      opening: sum.opening + row.opening,
      closing: sum.closing + row.closing,
      revenue: sum.revenue + row.revenue,
      expenses: sum.expenses + row.expenses,
      shop_expenses: sum.shop_expenses + row.shop_expenses,
      net: sum.net + row.net,
    }), { opening: 0, closing: 0, revenue: 0, expenses: 0, shop_expenses: 0, net: 0 });

    if (format === "xlsx") {
      const workbook = new ExcelJS.Workbook();
      const sheet = workbook.addWorksheet("Revenus et dépenses");
      sheet.mergeCells("A1:G1");
      sheet.getCell("A1").value = "Rapport complet des revenus et dépenses";
      sheet.getCell("A1").font = { bold: true, size: 16, color: { argb: "FFFFFFFF" } };
      sheet.getCell("A1").alignment = { horizontal: "center" };
      sheet.getCell("A1").fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF166F68" } };
      sheet.mergeCells("A2:G2");
      sheet.getCell("A2").value = `Période du ${from} au ${to}`;
      sheet.getCell("A2").alignment = { horizontal: "center" };
      sheet.columns = [
        { header: "Date", key: "date", width: 14 },
        { header: "Ouverture", key: "opening", width: 16 },
        { header: "Fermeture", key: "closing", width: 16 },
        { header: "Revenus", key: "revenue", width: 16 },
        { header: "Dépenses", key: "expenses", width: 16 },
        { header: "Dépenses du local", key: "shop_expenses", width: 20 },
        { header: "Revenu net", key: "net", width: 16 },
      ];
      sheet.addRow(["Date", "Ouverture", "Fermeture", "Revenus", "Dépenses", "Dépenses du local", "Revenu net"]);
      rows.forEach((row) => sheet.addRow(row));
      const headerRow = sheet.getRow(3);
      headerRow.font = { bold: true, color: { argb: "FFFFFFFF" } };
      headerRow.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF166F68" } };
      headerRow.alignment = { horizontal: "center", vertical: "middle", wrapText: true };
      headerRow.height = 26;
      sheet.addRow({
        date: "TOTAL",
        opening: totals.opening,
        closing: totals.closing,
        revenue: totals.revenue,
        expenses: totals.expenses,
        shop_expenses: totals.shop_expenses,
        net: totals.net,
      });
      const totalRow = sheet.lastRow!;
      totalRow.font = { bold: true, color: { argb: "FF166F68" } };
      totalRow.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFEAF6F3" } };
      for (let rowNumber = 3; rowNumber <= totalRow.number; rowNumber++) {
        for (let columnNumber = 1; columnNumber <= 7; columnNumber++) {
          sheet.getCell(rowNumber, columnNumber).border = {
            top: { style: "thin", color: { argb: "FFDCE4E8" } },
            left: { style: "thin", color: { argb: "FFDCE4E8" } },
            bottom: { style: "thin", color: { argb: "FFDCE4E8" } },
            right: { style: "thin", color: { argb: "FFDCE4E8" } },
          };
        }
      }
      sheet.views = [{ state: "frozen", ySplit: 3 }];
      sheet.autoFilter = "A3:G3";
      for (let rowNumber = 4; rowNumber <= sheet.lastRow!.number; rowNumber++) {
        for (let columnNumber = 2; columnNumber <= 7; columnNumber++) {
          sheet.getCell(rowNumber, columnNumber).numFmt = '#,##0.00 "DZD"';
          sheet.getCell(rowNumber, columnNumber).alignment = { horizontal: "right" };
        }
      }
      const expenseSheet = workbook.addWorksheet("Détail des dépenses");
      expenseSheet.columns = [
        { header: "Date", key: "business_date", width: 14 },
        { header: "Nom de la dépense", key: "name", width: 28 },
        { header: "Montant", key: "amount", width: 16 },
        { header: "Catégorie", key: "category_name", width: 20 },
        { header: "Type", key: "expense_type", width: 18 },
      ];
      expenses.forEach((expense) => expenseSheet.addRow({
        ...expense,
        expense_type: expense.expense_type === "SHOP" ? "Dépense du local" : "Autre dépense",
      }));
      expenseSheet.addRow({
        business_date: "TOTAL",
        name: "",
        amount: expenses.reduce((sum, expense) => sum + expense.amount, 0),
        category_name: "",
        expense_type: "",
      });
      const expenseTotalRow = expenseSheet.lastRow!;
      expenseTotalRow.font = { bold: true, color: { argb: "FF166F68" } };
      expenseTotalRow.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFEAF6F3" } };
      expenseSheet.getRow(1).font = { bold: true, color: { argb: "FFFFFFFF" } };
      expenseSheet.getRow(1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF166F68" } };
      expenseSheet.views = [{ state: "frozen", ySplit: 1 }];
      expenseSheet.autoFilter = "A1:E1";
      for (let rowNumber = 2; rowNumber <= expenseSheet.lastRow!.number; rowNumber++) {
        expenseSheet.getCell(rowNumber, 3).numFmt = '#,##0.00 "DZD"';
        expenseSheet.getCell(rowNumber, 3).alignment = { horizontal: "right" };
      }
      await workbook.xlsx.writeFile(filePath);
    } else {
      const tableRows = [
        new TableRow({ tableHeader: true, children: ["Date", "Ouverture", "Fermeture", "Revenus", "Dépenses", "Dépenses du local", "Net"].map((text) =>
          new TableCell({ children: [new Paragraph({ children: [new TextRun({ text, bold: true, color: "FFFFFF" })] })] })) }),
        ...rows.map((row) => new TableRow({ children: [
          row.date, row.opening, row.closing, row.revenue, row.expenses, row.shop_expenses, row.net,
        ].map((value) => new TableCell({ children: [new Paragraph(String(value))] })) })),
        new TableRow({ children: [
          "TOTAL", totals.opening, totals.closing, totals.revenue, totals.expenses, totals.shop_expenses, totals.net,
        ].map((value) => new TableCell({ children: [new Paragraph({ children: [new TextRun({ text: String(value), bold: true, color: "166F68" })] })] })) }),
      ];
      const doc = new Document({ sections: [{ children: [
        new Paragraph({ children: [new TextRun({ text: "Rapport des revenus et dépenses", bold: true, size: 32, color: "166F68" })] }),
        new Paragraph(`Période: ${from} au ${to}`),
        new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, rows: tableRows }),
        new Paragraph({ children: [new TextRun({ text: "Détail des dépenses", bold: true, size: 24, color: "166F68" })] }),
        new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, rows: [
          new TableRow({ tableHeader: true, children: ["Date", "Nom", "Montant", "Catégorie", "Type"].map((text) =>
            new TableCell({ children: [new Paragraph({ children: [new TextRun({ text, bold: true, color: "FFFFFF" })] })] })) }),
          ...expenses.map((expense) => new TableRow({ children: [
            expense.business_date,
            expense.name,
            expense.amount,
            expense.category_name ?? "Sans catégorie",
            expense.expense_type === "SHOP" ? "Dépense du local" : "Autre dépense",
          ].map((value) => new TableCell({ children: [new Paragraph(String(value))] })) })),
          new TableRow({ children: [
            "TOTAL", "", expenses.reduce((sum, expense) => sum + expense.amount, 0), "", "",
          ].map((value) => new TableCell({ children: [new Paragraph({ children: [new TextRun({ text: String(value), bold: true, color: "166F68" })] })] })) }),
        ] }),
      ] }] });
      fs.writeFileSync(filePath, await Packer.toBuffer(doc));
    }
    const openError = await shell.openPath(filePath);
    if (openError) throw new Error(`تعذر فتح التقرير مباشرةً: ${openError}`);
    return filePath;
  });
}

app.whenReady().then(() => {
  context = openDatabase(app.getPath("userData"));
  service = new BusinessService(context);
  registerHandlers();
  createWindow();
  const createDailyBackup = () => {
    try { createAutomaticBackup(context); }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("Automatic backup failed:", message);
      dialog.showErrorBox("تعذر إنشاء النسخة الاحتياطية التلقائية", message);
    }
  };
  createDailyBackup();
  const backupTimer = setInterval(createDailyBackup, 24 * 60 * 60 * 1000);
  app.on("before-quit", () => clearInterval(backupTimer));
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", () => {
  if (context?.db.open) {
    context.db.pragma("wal_checkpoint(TRUNCATE)");
    context.db.close();
  }
});

