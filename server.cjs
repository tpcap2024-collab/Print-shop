/** Step 1: run testSaveOrderToSheet from a spreadsheet-bound Apps Script. */
function testSaveOrderToSheet() {
  const book = SpreadsheetApp.getActiveSpreadsheet();
  if (!book) throw new Error('เปิด Apps Script จากเมนูส่วนขยายของ Google Sheets ก่อน');
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const tabName = 'Orders_Test';
    const headers = ['order_id', 'created_at', 'status', 'estimate_thb', 'confirmed_thb', 'items_json'];
    const sheet = book.getSheetByName(tabName) || book.insertSheet(tabName);
    if (sheet.getLastRow() === 0) {
      sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
      sheet.setFrozenRows(1);
    } else {
      const existing = sheet.getRange(1, 1, 1, headers.length).getValues()[0];
      if (headers.some((value, i) => value !== existing[i])) {
        throw new Error('หัวตาราง Orders_Test ไม่ตรงกับไฟล์นี้ จึงไม่ได้เขียนข้อมูล');
      }
    }
    const item = {service: 1, label: 'ปริ้นงานจากไฟล์', size: 'A4', option: 'สี', qty: 5, unitPrice: 8};
    item.amount = item.qty * item.unitPrice;
    const id = 'TEST-' + Utilities.getUuid().slice(0, 12);
    sheet.appendRow([id, new Date().toISOString(), 'pending', item.amount, '', JSON.stringify([item])]);
    SpreadsheetApp.flush();
    console.log('บันทึก ' + id + ' | ยอดเบื้องต้น ' + item.amount + ' บาท | รอร้านยืนยัน');
    return id;
  } finally {
    lock.releaseLock();
  }
}

// Paste below the existing code. Replace only the value inside the quotes.
const TEST_DRIVE_FOLDER_ID = '1Thycp_dUaEzdXuzi43hqI2XwoZQAtlUz';

function testSaveFileToDrive() {
  const folderId = TEST_DRIVE_FOLDER_ID.trim();
  if (folderId === 'PASTE_FOLDER_ID_HERE' || !/^[A-Za-z0-9_-]+$/.test(folderId)) {
    throw new Error('ใส่ Folder ID จากลิงก์ Google Drive ก่อน');
  }
  const book = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = book && book.getSheetByName('Orders_Test');
  if (!sheet || sheet.getLastRow() < 2) throw new Error('ไม่พบออเดอร์ใน Orders_Test');
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const expected = ['order_id', 'created_at', 'status', 'estimate_thb', 'confirmed_thb', 'items_json'];
    const header = sheet.getRange(1, 1, 1, 7).getValues()[0];
    if (expected.some((value, i) => value !== header[i]) || (header[6] && header[6] !== 'drive_file_id')) {
      throw new Error('หัวตาราง Orders_Test ไม่ตรง จึงไม่ได้สร้างไฟล์');
    }
    const rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, 7).getValues();
    let index = rows.length - 1;
    while (index >= 0 && !(String(rows[index][0]).startsWith('TEST-') && !rows[index][6])) index--;
    if (index < 0) throw new Error('ไม่มีออเดอร์ TEST ที่ยังไม่แนบไฟล์ หากต้องการทดสอบอีกครั้งให้รัน testSaveOrderToSheet ก่อน');
    const orderId = rows[index][0];
    const folder = DriveApp.getFolderById(folderId);
    if (folder.getName() !== 'PrintShop_Orders_Test' || folder.getSharingAccess() !== DriveApp.Access.PRIVATE) {
      throw new Error('เลือกโฟลเดอร์ PrintShop_Orders_Test ที่ตั้งการเข้าถึงทั่วไปเป็น จำกัด (Restricted)');
    }
    const file = folder.createFile(orderId + '.txt', 'ไฟล์ทดสอบร้านปริ้น\nออเดอร์: ' + orderId, MimeType.PLAIN_TEXT);
    if (!header[6]) sheet.getRange(1, 7).setValue('drive_file_id');
    sheet.getRange(index + 2, 7).setValue(file.getId());
    SpreadsheetApp.flush();
    console.log('บันทึกไฟล์ทดสอบและรหัสไฟล์ในคอลัมน์ G สำหรับ ' + orderId);
  } finally {
    lock.releaseLock();
  }
}
